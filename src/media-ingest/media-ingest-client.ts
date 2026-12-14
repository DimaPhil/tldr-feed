import { type Image, fetchImage, fetchJson, joinUrl } from '../lib/http.js';
import type { MediaSource } from '../domain/models.js';
import type { SettingsReader } from '../settings/settings-store.js';

/** `article`: a structured article with video frames instead of free text (codex, claude-code). */
export type MediaJobKind = 'understanding' | 'article';

export interface MediaJobRequest {
  kind: MediaJobKind;
  source: MediaSource;
  provider: string;
  prompt: string;
  force?: boolean;
  idempotencyKey: string;
}

export interface MediaJob {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  /** Shaped by the job kind; an `article` result is validated by `parseArticleResult`. */
  result: { text?: string; translatedText?: string } | null;
  /** `retryable`: Media Ingest's verdict whether the same request may succeed later. */
  error: { code: string; message: string; retryable?: boolean } | null;
}

/** Minimal client for the Media Ingest REST API (`/v1/jobs`). */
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

  /** A frame of an `article` result (WebP); null when Media Ingest no longer has it. */
  async frame(id: string): Promise<Image | null> {
    const base = await this.settings.require('media_ingest_url', 'Media Ingest URL');
    const token = await this.settings.require('media_ingest_token', 'Media Ingest token');
    return fetchImage(joinUrl(base, `/v1/frames/${encodeURIComponent(id)}`), {
      service: 'media-ingest',
      headers: { authorization: `Bearer ${token}` },
    });
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const base = await this.settings.require('media_ingest_url', 'Media Ingest URL');
    const token = await this.settings.require('media_ingest_token', 'Media Ingest token');
    return fetchJson(joinUrl(base, path), {
      service: 'media-ingest',
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
}
