import { type Image, type RequestOptions, fetchImage, fetchJson, joinUrl } from '../lib/http.js';
import type { MediaSource } from '../domain/models.js';
import type { SettingsReader } from '../settings/settings-store.js';

/** `article`: a structured article with video frames instead of free text (codex, claude-code). */
export type MediaJobKind = 'understanding' | 'article';

/**
 * How Media Ingest turns speech into text for agent providers: `auto` (its default when omitted:
 * original YouTube captions, else local), `local`, or `codex` (Codex's audio model).
 * Gemini rejects it.
 */
export type MediaSpeech = 'auto' | 'local' | 'codex';

export interface MediaJobRequest {
  kind: MediaJobKind;
  source: MediaSource;
  provider: string;
  model?: string;
  prompt: string;
  force?: boolean;
  speech?: MediaSpeech;
  idempotencyKey: string;
}

export interface MediaJob {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  /** What it is doing (resolving, downloading, transcribing, framing, writing, …). */
  stage?: string;
  /** Shaped by the job kind; an `article` result is validated by `parseArticleResult`. */
  result: { text?: string; translatedText?: string } | null;
  /**
   * `retryable`: Media Ingest's verdict whether the same request may succeed later. `details`:
   * flat diagnostics such as the `stage` it failed in and, for an unclassified failure, the
   * `errorName` behind its generic message; for a failed tool its `tool`, `exitCode` and a
   * sanitized `stderr` tail.
   */
  error: {
    code: string;
    message: string;
    retryable?: boolean;
    details?: Record<string, string | number | boolean | null>;
  } | null;
}

/** Subscription agents that answer text prompts through Media Ingest. */
export type AgentProvider = 'codex' | 'claude-code';

export interface AgentModel {
  id: string;
  name: string;
}

export interface AgentCompletion {
  provider: AgentProvider;
  model: string;
  /** Standing instructions, placed before the input. */
  instructions: string;
  input: string;
}

/** Listing models backs a form control: fail fast. */
const AGENT_MODELS_TIMEOUT_MS = 60_000;
/** Media Ingest answers within 90 s of lock wait plus 3 min of run (under fetch's 300 s). */
const AGENT_COMPLETION_TIMEOUT_MS = 290_000;

/** Minimal client for the Media Ingest REST API (`/v1/jobs`, `/v1/completions`). */
export class MediaIngestClient {
  constructor(private readonly settings: SettingsReader) {}

  submit(request: MediaJobRequest): Promise<MediaJob> {
    const { idempotencyKey, ...rest } = request;
    return this.call('POST', '/v1/jobs', { request: rest, idempotencyKey });
  }

  get(id: string): Promise<MediaJob> {
    return this.call('GET', `/v1/jobs/${encodeURIComponent(id)}`);
  }

  retry(id: string): Promise<MediaJob> {
    return this.call('POST', `/v1/jobs/${encodeURIComponent(id)}/retry`, {});
  }

  /** Ends a queued or running job (failed, code `canceled`); a finished job stays as it is. */
  cancel(id: string): Promise<MediaJob> {
    return this.call('POST', `/v1/jobs/${encodeURIComponent(id)}/cancel`, {});
  }

  /** A frame of an `article` result (WebP); null when Media Ingest no longer has it. */
  async frame(id: string): Promise<Image | null> {
    const base = await this.settings.require('media_ingest_url', 'Media Ingest URL');
    const token = await this.settings.require('media_ingest_token', 'Media Ingest token');
    return fetchImage(joinUrl(base, `/v1/frames/${encodeURIComponent(id)}`), {
      service: 'media-ingest',
      headers: { authorization: `Bearer ${token}` },
    });
  }

  /** The models a subscription agent offers its logged-in account. */
  async agentModels(provider: AgentProvider): Promise<AgentModel[]> {
    const { models } = await this.call<{ models: AgentModel[] }>(
      'GET',
      `/v1/agents/${encodeURIComponent(provider)}/models`,
      undefined,
      { timeoutMs: AGENT_MODELS_TIMEOUT_MS },
    );
    return models;
  }

  /**
   * One text answer from a subscription agent. A busy agent answers with a retryable error, so
   * the analysis is retried later.
   */
  async complete(request: AgentCompletion, cancel?: AbortSignal): Promise<string> {
    const { text } = await this.call<{ text: string }>('POST', '/v1/completions', request, {
      timeoutMs: AGENT_COMPLETION_TIMEOUT_MS,
      ...(cancel ? { cancel } : {}),
    });
    return text;
  }

  private async call<T>(
    method: string,
    path: string,
    body?: unknown,
    options: Pick<RequestOptions, 'timeoutMs' | 'cancel'> = {},
  ): Promise<T> {
    const base = await this.settings.require('media_ingest_url', 'Media Ingest URL');
    const token = await this.settings.require('media_ingest_token', 'Media Ingest token');
    return fetchJson(joinUrl(base, path), {
      ...options,
      service: 'media-ingest',
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
}
