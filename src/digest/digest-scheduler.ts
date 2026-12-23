import type { DigestsRepo } from '../db/digests-repo.js';
import type { DigestClaim, DigestSettings } from '../domain/digest.js';
import { RETRY_DELAYS_MS } from '../domain/models.js';
import { type Clock, systemClock } from '../lib/clock.js';
import { UserError, errorMessage, isTransient } from '../lib/errors.js';
import { errorFields, logEvent, withLogContext } from '../lib/log.js';
import type { DigestWriter } from './digest-writer.js';
import { isTimeOfDay, isTimeZone, slotsAround } from './schedule.js';

/** Longer than an agent may take to answer (see `MediaIngestClient.complete`). */
const LEASE_MS = 10 * 60_000;
const ERROR_RETRY_MS = 60_000;
/** Timers do not run while a machine sleeps: look at the clock at least this often. */
const MAX_TIMER_MS = 10 * 60_000;

/**
 * Writes the digests of all sections at their scheduled times and on request, one at a time.
 * Between them it sleeps without touching the database, so Neon can suspend. A time missed while
 * the app was down is made up for at startup (a section's latest one), and a run cut short starts
 * over.
 */
export class DigestScheduler {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private current: Promise<void> | null = null;
  /** Something changed during the current round: look again before sleeping. */
  private again = false;
  private abort = new AbortController();

  constructor(
    private readonly digests: DigestsRepo,
    private readonly writer: Pick<DigestWriter, 'write'>,
    private readonly llms: { get(id: string): unknown },
    private readonly clock: Clock = systemClock,
  ) {}

  start(): void {
    this.running = true;
    this.abort = new AbortController();
    this.wake();
  }

  /** A digest being written goes back to the queue for the next start. */
  async stop(): Promise<void> {
    this.running = false;
    this.clearTimer();
    this.abort.abort();
    await this.current;
  }

  /** Validates and saves the settings; the new schedule applies at once. */
  async configure(settings: DigestSettings): Promise<void> {
    const times = [...new Set(settings.times)].toSorted();
    const wrong = times.find((time) => !isTimeOfDay(time));
    if (wrong !== undefined) throw new UserError(`"${wrong}" is not a time like 08:00`);
    if (!isTimeZone(settings.timeZone))
      throw new UserError(`"${settings.timeZone}" is not a time zone like Europe/Berlin`);
    this.llms.get(settings.provider);
    if (!settings.model) throw new UserError('Choose a model');
    await this.digests.saveSettings({ ...settings, times });
    this.wake();
  }

  /**
   * Starts a digest of what came since the section's earlier ones; returns its id, or that of the
   * newest digest while it is still being written.
   */
  async create(sectionId: number): Promise<number> {
    const [settings, latest, posts] = await Promise.all([
      this.digests.settingsOf(sectionId),
      this.digests.latest(sectionId),
      this.digests.posts({ id: 0, sectionId, windowEnd: new Date(this.clock.now()) }),
    ]);
    if (!settings) throw new UserError('Set up this digest first (Admin → Digests)');
    if (latest?.status === 'queued' || latest?.status === 'running') return latest.id;
    if (posts.length === 0) throw new UserError('No analyzed posts in the last 24 hours');
    if (posts.every((post) => post.coveredIn !== null))
      throw new UserError('Nothing new since the last digest. To redo that one, use Regenerate.');
    const id = await this.digests.create(sectionId);
    this.wake();
    return id;
  }

  /**
   * Writes a digest again for the same 24 hours, from the posts, channels and settings of now. It
   * replaces the old text, which does not count as already told.
   */
  async rewrite(id: number): Promise<void> {
    await this.digests.requeue(id);
    this.wake();
  }

  private wake(): void {
    if (!this.running) return;
    if (this.current) {
      this.again = true;
      return;
    }
    this.clearTimer();
    this.current = this.round().then((wait) => {
      this.current = null;
      if (this.again) {
        this.again = false;
        this.wake();
      } else if (this.running) this.sleepUntil(this.clock.now() + wait);
    });
  }

  private sleepUntil(at: number): void {
    const left = at - this.clock.now();
    this.timer = this.clock.setTimeout(
      () => (this.clock.now() >= at ? this.wake() : this.sleepUntil(at)),
      Math.min(Math.max(0, left), MAX_TIMER_MS),
    );
  }

  private clearTimer(): void {
    if (this.timer) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  /** Does everything that is due; returns how long nothing else will be. Never rejects. */
  private async round(): Promise<number> {
    try {
      const now = this.clock.now();
      const schedules = (await this.digests.settings()).flatMap(
        ({ sectionId, times, timeZone }) => {
          const slots = slotsAround(times, timeZone, now);
          return slots ? [{ sectionId, ...slots }] : [];
        },
      );
      const scheduled = await this.digests.schedule(
        schedules.map(({ sectionId, last }) => ({ sectionId, at: new Date(last) })),
      );
      if (scheduled > 0) logEvent('info', 'digest.scheduled', { digests: scheduled });
      while (this.running) {
        const claim = await this.digests.claimNext(LEASE_MS);
        if (!claim) break;
        await withLogContext({ digestId: claim.id }, () => this.run(claim));
      }
      const pending = await this.digests.msUntilNext(LEASE_MS);
      // Writing may have taken us past a scheduled time: from `now`, before it, not from here.
      return Math.min(
        ...schedules.map(({ next }) => next - this.clock.now()),
        pending ?? Infinity,
        2 ** 31, // no schedule and nothing pending: only a change wakes it
      );
    } catch (error) {
      logEvent('error', 'digest.round_failed', errorFields(error));
      return ERROR_RETRY_MS;
    }
  }

  private async run(claim: DigestClaim): Promise<void> {
    const started = this.clock.now();
    const { signal } = this.abort;
    try {
      const result = await this.writer.write(claim, signal);
      const stored = await this.digests.complete(claim, result);
      logEvent(stored ? 'info' : 'warn', stored ? 'digest.written' : 'digest.claim_lost', {
        posts: result.postIds.length,
        durationMs: this.clock.now() - started,
      });
    } catch (error) {
      if (signal.aborted) return this.digests.retryLater(claim, null, 0);
      const delay = isTransient(error) ? RETRY_DELAYS_MS[claim.attempts - 1] : undefined;
      logEvent('warn', delay === undefined ? 'digest.failed' : 'digest.retry_scheduled', {
        attempts: claim.attempts,
        durationMs: this.clock.now() - started,
        ...errorFields(error),
      });
      if (delay === undefined) await this.digests.fail(claim, errorMessage(error));
      else await this.digests.retryLater(claim, errorMessage(error), delay);
    }
  }
}
