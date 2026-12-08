export interface OmniVoiceClientOptions {
  baseUrl: string;
  timeoutMs: number;
}

export interface SpeechRequest {
  input: string;
  /** Maps to OmniVoice `profile_id` (voice profile UUID). */
  voice?: string;
  /** Reserved — OmniVoice picks its active TTS engine via /engines/select. Ignored here. */
  model?: string;
  /**
   * OmniVoice currently always emits WAV. We keep the field for forwards-compat
   * but the upstream response is `audio/wav` regardless of what is requested.
   */
  response_format?: 'mp3' | 'wav' | 'opus' | 'flac' | 'aac' | 'pcm';
  speed?: number;
  /** Not supported by /generate. Kept for API back-compat. */
  stream?: boolean;
  /** Language hint, e.g. "English", "Spanish", … */
  language?: string;
  /** Optional natural-language style instruction. Without a `voice` it designs a voice from attributes. */
  instruct?: string;
  /** Sampling seed — pins the timbre of a designed (instruct-only) voice. */
  seed?: number;
}

export interface TranscribeOptions {
  language?: string;
  task?: 'transcribe' | 'translate';
  /** OmniVoice ASR backend id (e.g. "whisperx", "faster-whisper", "pytorch-whisper"). */
  model?: string;
  /** OmniVoice transcription mode (engine-specific). */
  mode?: string;
}

export interface OmniVoiceTranscription {
  text: string;
  language?: string;
  segments?: Array<{ start: number; end: number; text: string }>;
  durationS?: number;
  transcriptionTimeS?: number;
  engine?: string;
  raw: unknown;
}

interface OmniVoiceProfile {
  id?: unknown;
  name?: unknown;
  language?: unknown;
}

/**
 * Thin client around OmniVoice-Studio's native HTTP API on port 3900.
 *
 * Endpoints used:
 *   GET  /health                 — service liveness
 *   GET  /profiles               — voice profiles (the user-facing "voices")
 *   POST /generate               — TTS, multipart in, raw audio/wav out
 *   POST /transcribe             — STT, multipart in, JSON out
 */
export class OmniVoiceClient {
  constructor(private readonly options: OmniVoiceClientOptions) {}

  async getHealth(): Promise<{ ok: boolean; status: number; error?: string }> {
    try {
      const response = await this.fetchWithTimeout('/health', { method: 'GET' });
      if (response.ok) return { ok: true, status: response.status };
      const fallback = await this.fetchWithTimeout('/profiles', { method: 'GET' });
      return { ok: fallback.ok, status: fallback.status, error: fallback.ok ? undefined : `Upstream HTTP ${fallback.status}` };
    } catch (err) {
      return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Returns voice profiles as plain `{id, name}` so callers don't depend on
   * OmniVoice's wire shape. OmniVoice exposes both user voice profiles
   * (`/profiles`) and a curated gallery (`/gallery/voices`); we surface
   * profiles since they're the ones used as `profile_id` on /generate.
   */
  async listVoices(): Promise<{ voices: Array<{ id: string; name: string }> }> {
    const response = await this.fetchWithTimeout('/profiles', { method: 'GET' });
    const data = await this.safeJson(response);
    const raw = Array.isArray(data) ? data : [];
    const voices: Array<{ id: string; name: string }> = [];
    for (const entry of raw as OmniVoiceProfile[]) {
      if (!entry || typeof entry !== 'object') continue;
      const id = typeof entry.id === 'string' ? entry.id : undefined;
      if (!id) continue;
      const name = typeof entry.name === 'string' ? entry.name : id;
      voices.push({ id, name });
    }
    return { voices };
  }

  /**
   * Create (clone) a voice profile in OmniVoice from a reference audio sample.
   * Maps to `POST /profiles` (multipart) — see OmniVoice's `api/routers/profiles.py`.
   * Returns the created profile id (an 8-char uuid prefix assigned by OmniVoice).
   */
  async createProfile(opts: {
    name: string;
    refAudio: Uint8Array;
    refText: string;
    filename?: string;
    mimeType?: string;
    language?: string;
    instruct?: string;
    seed?: number;
    personality?: string;
  }): Promise<{ id: string; name: string }> {
    const form = new FormData();
    form.append('name', opts.name);
    form.append(
      'ref_audio',
      new Blob([new Uint8Array(opts.refAudio)], { type: opts.mimeType || 'audio/wav' }),
      opts.filename || 'ref.wav',
    );
    form.append('ref_text', opts.refText ?? '');
    if (opts.instruct) form.append('instruct', opts.instruct);
    if (opts.language) form.append('language', opts.language);
    if (typeof opts.seed === 'number') form.append('seed', String(opts.seed));
    if (opts.personality) form.append('personality', opts.personality);

    const response = await this.fetchWithTimeout('/profiles', { method: 'POST', body: form });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`[OmniVoiceClient] createProfile ${response.status}: ${errText.slice(0, 500)}`);
    }
    const data = (await response.json()) as { id?: unknown; name?: unknown };
    const id = typeof data.id === 'string' ? data.id : '';
    if (!id) throw new Error(`[OmniVoiceClient] createProfile: missing id in response`);
    const name = typeof data.name === 'string' ? data.name : opts.name;
    return { id, name };
  }

  /**
   * Quick presence check used by the reconciler — returns true if `/profiles/<id>`
   * exists, false on 404, throws on other upstream errors.
   */
  async hasProfile(profileId: string): Promise<boolean> {
    if (!profileId) return false;
    const response = await this.fetchWithTimeout(`/profiles/${encodeURIComponent(profileId)}`, { method: 'GET' });
    if (response.status === 404) return false;
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`[OmniVoiceClient] hasProfile ${response.status}: ${errText.slice(0, 200)}`);
    }
    return true;
  }

  /**
   * Delete a voice profile from OmniVoice. Used by the reconciler to clean up
   * stale profiles when a `voice_voices` row's reference audio or transcript
   * changes. 404s are swallowed (already gone is success).
   */
  async deleteProfile(profileId: string): Promise<void> {
    if (!profileId) return;
    const response = await this.fetchWithTimeout(`/profiles/${encodeURIComponent(profileId)}`, { method: 'DELETE' });
    if (response.status === 404) return;
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`[OmniVoiceClient] deleteProfile ${response.status}: ${errText.slice(0, 200)}`);
    }
  }

  /** Returns the upstream Response so the caller can stream/forward audio bytes. */
  async speech(request: SpeechRequest): Promise<Response> {
    const form = new FormData();
    form.append('text', request.input);
    if (request.language) form.append('language', request.language);
    if (request.voice) form.append('profile_id', request.voice);
    if (request.instruct) form.append('instruct', request.instruct);
    if (typeof request.speed === 'number') form.append('speed', String(request.speed));
    if (typeof request.seed === 'number') form.append('seed', String(request.seed));
    return this.fetchWithTimeout('/generate', {
      method: 'POST',
      body: form,
    });
  }

  // ── Engine device control (backed by the sysmon_patch router) ────────────

  /** Current engine device + load state. Returns the raw sysmon payload. */
  async getEngineStatus(): Promise<Record<string, unknown>> {
    const response = await this.fetchWithTimeout('/sysmon/engine', { method: 'GET' });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`[OmniVoiceClient] engine status ${response.status}: ${errText.slice(0, 200)}`);
    }
    return (await response.json()) as Record<string, unknown>;
  }

  /** Switch the engine inference device. Returns {ok,status,body}. */
  async setEngineDevice(device: 'cpu' | 'cuda'): Promise<{ ok: boolean; status: number; body: unknown }> {
    const response = await this.fetchWithTimeout('/sysmon/engine/device', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device }),
    });
    const body = await this.safeJsonOrText(response);
    return { ok: response.ok, status: response.status, body };
  }

  /** Eagerly (re)load the TTS model on the current device. */
  async engineLoad(): Promise<{ ok: boolean; status: number; body: unknown }> {
    const response = await this.fetchWithTimeout('/sysmon/engine/load', { method: 'POST' });
    const body = await this.safeJsonOrText(response);
    return { ok: response.ok, status: response.status, body };
  }

  /** Unload TTS + capture ASR and free VRAM. */
  async engineUnload(): Promise<{ ok: boolean; status: number; body: unknown }> {
    const response = await this.fetchWithTimeout('/sysmon/engine/unload', { method: 'POST' });
    const body = await this.safeJsonOrText(response);
    return { ok: response.ok, status: response.status, body };
  }

  private async safeJsonOrText(response: Response): Promise<unknown> {
    const text = await response.text();
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      return { raw: text.slice(0, 500) };
    }
  }

  async transcribe(
    buffer: Buffer,
    opts: { filename: string; mimeType: string } & TranscribeOptions,
  ): Promise<OmniVoiceTranscription> {
    const form = new FormData();
    form.append(
      'audio',
      new Blob([new Uint8Array(buffer)], { type: opts.mimeType || 'application/octet-stream' }),
      opts.filename || 'audio.webm',
    );
    if (opts.language) form.append('language', opts.language);
    if (opts.model) form.append('model', opts.model);
    if (opts.mode) form.append('mode', opts.mode);
    // OmniVoice has no built-in translate task on /transcribe; if the caller
    // asks to translate we still hit /transcribe and let the upstream decide
    // (most backends transcribe to source language; future-proofed via opts.mode).

    const response = await this.fetchWithTimeout('/transcribe', {
      method: 'POST',
      body: form,
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`[OmniVoiceClient] ${response.status}: ${errText.slice(0, 500)}`);
    }

    const bodyText = await response.text();
    const trimmed = bodyText.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const data = JSON.parse(trimmed) as Record<string, unknown>;
        const text = typeof data.text === 'string' ? data.text.trim() : '';
        const language = typeof data.language === 'string' ? data.language : undefined;
        const segments = Array.isArray(data.segments)
          ? (data.segments as Array<Record<string, unknown>>)
              .map((s) => ({
                start: typeof s.start === 'number' ? s.start : 0,
                end: typeof s.end === 'number' ? s.end : 0,
                text: typeof s.text === 'string' ? s.text : '',
              }))
          : undefined;
        return {
          text,
          language,
          segments,
          durationS: typeof data.duration_s === 'number' ? data.duration_s : undefined,
          transcriptionTimeS: typeof data.transcription_time_s === 'number' ? data.transcription_time_s : undefined,
          engine: typeof data.engine === 'string' ? data.engine : undefined,
          raw: data,
        };
      } catch {
        /* fall through */
      }
    }
    return { text: trimmed, raw: { text: trimmed } };
  }

  private async safeJson(response: Response): Promise<unknown> {
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`[OmniVoiceClient] ${response.status}: ${text.slice(0, 200)}`);
    }
    if (!text.trim()) return null;
    return JSON.parse(text) as unknown;
  }

  private async fetchWithTimeout(path: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);
    try {
      return await fetch(`${this.options.baseUrl}${path}`, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }
}
