import { type ArticleResult, parseArticleResult } from '../article/article.js';
import type { MediaSource } from '../domain/models.js';
import { TransientError, isTransient } from '../lib/errors.js';
import { errorFields, logEvent } from '../lib/log.js';
import { type Sleep, sleep as defaultSleep } from '../lib/sleep.js';
import type { Image } from '../lib/http.js';
import type {
  MediaIngestClient,
  MediaJob,
  MediaJobKind,
  MediaSpeech,
} from '../media-ingest/media-ingest-client.js';

export class SubscriptionQuotaError extends Error {
  constructor(
    message: string,
    readonly stage: 'transcription' | 'writer',
  ) {
    super(message);
  }
}

function exhausted(job: MediaJob) {
  return job.error?.code === 'subscription_quota_exhausted';
}

export interface MediaAnalysisRequest {
  source: MediaSource;
  provider: string;
  model?: string;
  prompt: string;
  /** Process from scratch instead of reusing Media Ingest's retained result for this media. */
  force?: boolean;
  /** Omitted for Media Ingest's default; agent providers only. */
  speech?: MediaSpeech;
  idempotencyKey: string;
  onJob?: (jobId: string) => Promise<void>;
  /** Aborted when the analysis is stopped: polling ends at its next turn. */
  signal?: AbortSignal;
}

export interface MediaAnalyzerOptions {
  pollMs: number;
  timeoutMs: number;
}

/** Consecutive transient status-check failures tolerated while a job runs upstream. */
const MAX_POLL_ERRORS = 5;

/** Runs one Media Ingest job to completion. */
export class MediaAnalyzer {
  constructor(
    private readonly client: MediaIngestClient,
    private readonly options: MediaAnalyzerOptions,
    private readonly sleep: Sleep = defaultSleep,
  ) {}

  /** An understanding job: the model's free-text answer. */
  async analyze(request: MediaAnalysisRequest): Promise<string> {
    return resultText(await this.run('understanding', request));
  }

  /** An article job: the validated article and the frames its figures may show. */
  async analyzeArticle(request: MediaAnalysisRequest): Promise<ArticleResult> {
    const job = completed(await this.run('article', request));
    try {
      return parseArticleResult(job.result);
    } catch (error) {
      throw new Error(`Media Ingest job ${job.id} returned a ${(error as Error).message}`, {
        cause: error,
      });
    }
  }

  /** A frame of an article result; null when Media Ingest does not have it. */
  frame(id: string): Promise<Image | null> {
    return this.client.frame(id);
  }

  private async run(kind: MediaJobKind, request: MediaAnalysisRequest): Promise<MediaJob> {
    const { onJob, signal, ...submission } = request;
    const started = performance.now();
    let job = await this.client.submit({ kind, ...submission });
    const fields = {
      mediaJobId: /^[\w-]{1,128}$/.test(job.id) ? job.id : undefined,
      provider: request.provider,
      kind,
    };
    logEvent('info', 'media.submitted', fields);
    await onJob?.(job.id);
    let polls = 0;
    try {
      signal?.throwIfAborted();
      // The same idempotency key replays a previous job; respect a terminal failure.
      if (job.status === 'failed' && job.error?.retryable !== false && !exhausted(job)) {
        logEvent('info', 'media.retry', fields);
        job = await this.client.retry(job.id);
      }
      const deadline = Date.now() + this.options.timeoutMs;
      let errors = 0;
      while (job.status === 'queued' || job.status === 'running') {
        // Still running upstream: a later attempt with the same key picks the same job up again.
        if (Date.now() > deadline)
          throw new TransientError(
            `Media Ingest job ${job.id} is still running after ${Math.round(this.options.timeoutMs / 60_000)} min; the next run picks it up again`,
          );
        await abortable(this.sleep(this.options.pollMs), signal);
        polls++;
        try {
          job = await this.client.get(job.id);
          errors = 0;
        } catch (error) {
          if (!isTransient(error) || ++errors >= MAX_POLL_ERRORS) throw error;
          logEvent('warn', 'media.poll_retry', {
            ...fields,
            ...errorFields(error),
            errors,
            delayMs: this.options.pollMs,
          });
        }
      }
    } catch (error) {
      // Stopped: the stop may have missed this job (its id write is fenced off once the run is
      // stopped), so the run ends its own job.
      if (signal?.aborted && (job.status === 'queued' || job.status === 'running')) {
        const jobId = job.id;
        void this.client.cancel(jobId).then(
          () => logEvent('info', 'media.canceled', fields),
          (failure: unknown) =>
            logEvent('warn', 'media.cancel_failed', { ...fields, ...errorFields(failure) }),
        );
      }
      throw error;
    }
    logEvent('info', 'media.finished', {
      ...fields,
      polls,
      status: job.status === 'completed' ? 'completed' : 'failed',
      durationMs: Math.round(performance.now() - started),
    });
    return job;
  }
}

function completed(job: MediaJob): MediaJob & { result: NonNullable<MediaJob['result']> } {
  if (job.status === 'failed' || !job.result) {
    const stderr = job.error?.details?.stderr;
    const output = typeof stderr === 'string' && stderr.trim() ? ` — ${stderr.trim()}` : '';
    const message = `Media Ingest job ${job.id} failed${failureContext(job.error)}: ${job.error?.message ?? 'no result'}${output}`;
    if (exhausted(job)) {
      const stage = job.error?.details?.stage ?? job.stage;
      throw new SubscriptionQuotaError(
        message,
        stage === 'transcribing' ? 'transcription' : 'writer',
      );
    }
    // A retryable failure (source or provider briefly unavailable) is retried later with the
    // same key, which replays and retries this job; anything else fails the post.
    throw job.error?.retryable ? new TransientError(message) : new Error(message);
  }
  return job as MediaJob & { result: NonNullable<MediaJob['result']> };
}

/**
 * ` at framing (processing_failed, CommandError)`: where and how, beyond a generic message. The
 * failing tool's sanitized stderr tail (`details.stderr`) follows the message.
 */
function failureContext(error: MediaJob['error']): string {
  if (!error) return '';
  const { stage, errorName } = error.details ?? {};
  const kind = [error.code, errorName].filter((part) => typeof part === 'string' && part);
  const where = typeof stage === 'string' && stage ? ` at ${stage}` : '';
  return kind.length ? `${where} (${kind.join(', ')})` : where;
}

function resultText(job: MediaJob): string {
  const { result } = completed(job);
  const text = (result.translatedText ?? result.text ?? '').trim();
  if (!text) throw new Error(`Media Ingest job ${job.id} returned no text`);
  return text;
}

/** `wait`, ended early (rejecting with the abort reason) when `signal` aborts. */
function abortable(wait: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return wait;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    wait.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, reject);
  });
}
