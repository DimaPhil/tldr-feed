import type { MediaSource } from '../domain/models.js';
import { TransientError, isTransient } from '../lib/errors.js';
import { type Sleep, sleep as defaultSleep } from '../lib/sleep.js';
import type { MediaIngestClient, MediaJob } from '../media-ingest/media-ingest-client.js';

export interface MediaAnalysisRequest {
  source: MediaSource;
  provider: string;
  prompt: string;
  /** Process from scratch instead of reusing Media Ingest's retained result for this media. */
  force?: boolean;
  idempotencyKey: string;
  onJob?: (jobId: string) => Promise<void>;
}

export interface MediaAnalyzerOptions {
  pollMs: number;
  timeoutMs: number;
}

/** Consecutive transient status-check failures tolerated while a job runs upstream. */
const MAX_POLL_ERRORS = 5;

/** Runs one Media Ingest understanding job to completion. */
export class MediaAnalyzer {
  constructor(
    private readonly client: MediaIngestClient,
    private readonly options: MediaAnalyzerOptions,
    private readonly sleep: Sleep = defaultSleep,
  ) {}

  async analyze(request: MediaAnalysisRequest): Promise<string> {
    const { onJob, ...submission } = request;
    let job = await this.client.submit(submission);
    await onJob?.(job.id);
    // The same idempotency key replays a previous job; give a failed one another chance.
    if (job.status === 'failed') job = await this.client.retry(job.id);
    const deadline = Date.now() + this.options.timeoutMs;
    let errors = 0;
    while (job.status === 'queued' || job.status === 'running') {
      // Still running upstream: a later attempt with the same key picks the same job up again.
      if (Date.now() > deadline) throw new TransientError(`Media Ingest job ${job.id} timed out`);
      await this.sleep(this.options.pollMs);
      try {
        job = await this.client.get(job.id);
        errors = 0;
      } catch (error) {
        if (!isTransient(error) || ++errors >= MAX_POLL_ERRORS) throw error;
      }
    }
    return resultText(job);
  }
}

function resultText(job: MediaJob): string {
  if (job.status === 'failed' || !job.result) {
    const message = `Media Ingest job ${job.id} failed: ${job.error?.message ?? 'no result'}`;
    // A retryable failure (source or provider briefly unavailable) is retried later with the
    // same key, which replays and retries this job; anything else fails the post.
    throw job.error?.retryable ? new TransientError(message) : new Error(message);
  }
  const text = (job.result.translatedText ?? job.result.text).trim();
  if (!text) throw new Error(`Media Ingest job ${job.id} returned no text`);
  return text;
}
