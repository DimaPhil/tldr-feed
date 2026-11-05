import type { MediaSource } from '../domain/models.js';
import { type Sleep, sleep as defaultSleep } from '../lib/sleep.js';
import type { MediaIngestClient, MediaJob } from '../media-ingest/media-ingest-client.js';

export interface MediaAnalysisRequest {
  source: MediaSource;
  provider: string;
  prompt: string;
  idempotencyKey: string;
  onJob?: (jobId: string) => Promise<void>;
}

export interface MediaAnalyzerOptions {
  pollMs: number;
  timeoutMs: number;
}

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
    while (job.status === 'queued' || job.status === 'running') {
      if (Date.now() > deadline) throw new Error(`Media Ingest job ${job.id} timed out`);
      await this.sleep(this.options.pollMs);
      job = await this.client.get(job.id);
    }
    return resultText(job);
  }
}

function resultText(job: MediaJob): string {
  if (job.status === 'failed' || !job.result)
    throw new Error(`Media Ingest job ${job.id} failed: ${job.error?.message ?? 'no result'}`);
  return job.result.translatedText ?? job.result.text;
}
