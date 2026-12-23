import { describe, expect, it } from 'vitest';
import type { PostStatus } from '../../src/domain/models.js';
import { assertNever, invariant } from '../../src/lib/invariant.js';

/**
 * Exhaustive BFS state-space model checker mirroring `formal/post-lifecycle.tla`.
 * Explores EVERY reachable interleaving of sync content growth, auto-follow sweeps, manual
 * enqueue and stop, claims, transient retries, lease expirations, stale recovery, and zombie workers.
 */

interface Worker {
  readonly token: number;
  readonly version: number;
  readonly live: boolean;
}

interface State {
  readonly status: PostStatus;
  readonly attempts: number;
  readonly claimToken: number;
  readonly contentVersion: number;
  readonly analyzedVersion: number;
  readonly contentChanged: boolean;
  readonly retryPending: boolean;
  readonly forceFresh: boolean;
  readonly leaseExpired: boolean;
  readonly workers: readonly Worker[];
}

interface ModelConfig {
  maxAttempts: number;
  maxVersions: number;
  maxTokens: number;
  /** Toggle off to prove the checker finds counterexamples without claim-token fencing. */
  fencing: boolean;
  /** Toggle off to prove the checker finds counterexamples without resetting attempts on content change. */
  resetAttemptsOnContentChange: boolean;
}

interface Transition {
  action: string;
  next: State;
  zombieWriteAttempted?: boolean;
  zombieMutated?: boolean;
}

const INITIAL: State = {
  status: 'new',
  attempts: 0,
  claimToken: 0,
  contentVersion: 1,
  analyzedVersion: 0,
  contentChanged: false,
  retryPending: false,
  forceFresh: false,
  leaseExpired: false,
  workers: [],
};

function keyOf(s: State): string {
  const ws = s.workers.map((w) => `${w.token}:${w.version}:${w.live ? 1 : 0}`).join(',');
  return `${s.status}|${s.attempts}|${s.claimToken}|${s.contentVersion}|${s.analyzedVersion}|${Number(s.contentChanged)}|${Number(s.retryPending)}|${Number(s.forceFresh)}|${Number(s.leaseExpired)}|${ws}`;
}

function nextTransitions(s: State, cfg: ModelConfig): Transition[] {
  const out: Transition[] = [];

  if (s.contentVersion < cfg.maxVersions) {
    out.push({
      action: 'SyncContentGrows',
      next: { ...s, contentVersion: s.contentVersion + 1, contentChanged: true },
    });
  }

  if (s.status === 'new' || (s.contentChanged && s.status !== 'queued' && s.status !== 'running')) {
    out.push({
      action: 'QueueFollowed',
      next: {
        ...s,
        status: 'queued',
        attempts: 0,
        retryPending: false,
        forceFresh: false,
        leaseExpired: false,
      },
    });
  }

  if (
    (s.status !== 'queued' && s.status !== 'running') ||
    (s.status === 'queued' && s.retryPending)
  ) {
    out.push({
      action: 'ManualEnqueue',
      next: {
        ...s,
        status: 'queued',
        attempts: 0,
        retryPending: false,
        forceFresh: s.status === 'done' || (s.status === 'queued' && s.forceFresh),
        leaseExpired: false,
      },
    });
  }

  if (s.status === 'queued' || s.status === 'running') {
    out.push({
      action: 'Stop',
      next: {
        ...s,
        status: 'failed',
        retryPending: false,
        leaseExpired: false,
        workers: s.workers.map((w) => ({ ...w, live: false })),
      },
    });
  }

  if (s.status === 'queued' && !s.retryPending && s.claimToken < cfg.maxTokens) {
    const token = s.claimToken + 1;
    out.push({
      action: `ClaimNext(token=${token})`,
      next: {
        ...s,
        status: 'running',
        attempts: s.attempts + 1,
        claimToken: token,
        contentChanged: false,
        leaseExpired: false,
        workers: [...s.workers, { token, version: s.contentVersion, live: true }],
      },
    });
  }

  if (s.status === 'queued' && s.retryPending) {
    out.push({ action: 'RetryDue', next: { ...s, retryPending: false } });
  }

  if (s.status === 'running' && !s.leaseExpired) {
    out.push({
      action: 'LeaseExpires',
      next: {
        ...s,
        leaseExpired: true,
        workers: s.workers.map((w) => ({ ...w, live: false })),
      },
    });
  }

  if (s.status === 'running' && s.leaseExpired) {
    out.push({
      action: 'RequeueStale',
      next: {
        ...s,
        status: s.attempts >= cfg.maxAttempts ? 'failed' : 'queued',
        leaseExpired: false,
      },
    });
  }

  for (const w of s.workers) {
    const remaining = s.workers.filter((other) => other.token !== w.token);
    const isZombie = w.token !== s.claimToken;
    const owns = s.status === 'running' && (cfg.fencing ? !isZombie : true);

    // WorkerComplete
    out.push({
      action: `WorkerComplete(token=${w.token})`,
      zombieWriteAttempted: isZombie && s.status === 'running',
      zombieMutated: isZombie && owns,
      next: owns
        ? {
            ...s,
            workers: remaining,
            analyzedVersion: w.version,
            retryPending: false,
            leaseExpired: false,
            status: s.contentChanged ? 'queued' : 'done',
            attempts: s.contentChanged && cfg.resetAttemptsOnContentChange ? 0 : s.attempts,
            forceFresh: s.contentChanged ? false : s.forceFresh,
          }
        : { ...s, workers: remaining },
    });

    // WorkerRetryLater
    const canRetry = owns && s.attempts < cfg.maxAttempts;
    out.push({
      action: `WorkerRetryLater(token=${w.token})`,
      zombieWriteAttempted: isZombie && s.status === 'running',
      zombieMutated: isZombie && canRetry,
      next: canRetry
        ? {
            ...s,
            workers: remaining,
            status: 'queued',
            retryPending: true,
            leaseExpired: false,
          }
        : { ...s, workers: remaining },
    });

    // WorkerHold
    out.push({
      action: `WorkerHold(token=${w.token})`,
      zombieWriteAttempted: isZombie && s.status === 'running',
      zombieMutated: isZombie && owns,
      next: owns
        ? {
            ...s,
            workers: remaining,
            status: 'queued',
            attempts: 0,
            retryPending: true,
            leaseExpired: false,
          }
        : { ...s, workers: remaining },
    });

    // WorkerFail
    out.push({
      action: `WorkerFail(token=${w.token})`,
      zombieWriteAttempted: isZombie && s.status === 'running',
      zombieMutated: isZombie && owns,
      next: owns
        ? {
            ...s,
            workers: remaining,
            status: 'failed',
            retryPending: false,
            leaseExpired: false,
          }
        : { ...s, workers: remaining },
    });
  }

  return out;
}

function checkInvariants(s: State, cfg: ModelConfig, tr?: Transition): string | null {
  if (tr?.zombieMutated) return 'NoZombieOverwrite: zombie worker mutated running post';
  if (s.attempts > cfg.maxAttempts)
    return `BoundedAttempts: attempts=${s.attempts} > ${cfg.maxAttempts}`;
  if (s.analyzedVersion > s.contentVersion)
    return `TypeOK: analyzedVersion=${s.analyzedVersion} > contentVersion=${s.contentVersion}`;
  if (s.status === 'done' && s.analyzedVersion !== s.contentVersion && !s.contentChanged) {
    return `NoLostContentChange: done at v${s.analyzedVersion} while latest is v${s.contentVersion} with contentChanged=false`;
  }
  if (s.status === 'done' && s.analyzedVersion < 1) {
    return 'DoneHasAnalysis: status=done with analyzedVersion=0';
  }
  for (const w of s.workers) {
    if (w.live && (s.status !== 'running' || w.token !== s.claimToken)) {
      return `LiveWorkerMatchesRunning: live worker token=${w.token} while status=${s.status}, claimToken=${s.claimToken}`;
    }
  }
  const tokens = new Set(s.workers.map((w) => w.token));
  if (tokens.size !== s.workers.length) return 'UniqueWorkerTokens: duplicate worker tokens';
  return null;
}

function explore(cfg: ModelConfig): {
  states: number;
  transitions: number;
  zombieAttempts: number;
  violation: { reason: string; trace: string[] } | null;
} {
  const visited = new Set<string>([keyOf(INITIAL)]);
  const queue: { state: State; trace: string[] }[] = [{ state: INITIAL, trace: [] }];
  let transitions = 0;
  let zombieAttempts = 0;

  while (queue.length > 0) {
    const { state, trace } = queue.shift()!;
    for (const tr of nextTransitions(state, cfg)) {
      transitions++;
      if (tr.zombieWriteAttempted) zombieAttempts++;
      const reason = checkInvariants(tr.next, cfg, tr);
      if (reason)
        return {
          states: visited.size,
          transitions,
          zombieAttempts,
          violation: { reason, trace: [...trace, tr.action] },
        };
      const k = keyOf(tr.next);
      if (!visited.has(k)) {
        visited.add(k);
        queue.push({ state: tr.next, trace: [...trace, tr.action] });
      }
    }
  }
  return { states: visited.size, transitions, zombieAttempts, violation: null };
}

describe('formal verification: Post lifecycle state machine (TLA+ mirror)', () => {
  const baseCfg: ModelConfig = {
    maxAttempts: 3,
    maxVersions: 3,
    maxTokens: 5,
    fencing: true,
    resetAttemptsOnContentChange: true,
  };

  it('proves all safety invariants hold across every reachable interleaving', () => {
    const result = explore(baseCfg);
    expect(result.violation).toBeNull();
    // Ensure non-trivial exploration including real zombie-worker races.
    expect(result.states).toBeGreaterThan(500);
    expect(result.zombieAttempts).toBeGreaterThan(50);
  });

  it('proves bounded liveness: every non-terminal state can drain to a quiescent state', () => {
    // From any reachable state, stepping without new content growth or crashes must terminate
    // in `done` (with analyzedVersion === contentVersion) or `failed`.
    const visited = new Set<string>([keyOf(INITIAL)]);
    const all: State[] = [INITIAL];
    for (let i = 0; i < all.length; i++) {
      for (const tr of nextTransitions(all[i]!, baseCfg)) {
        const k = keyOf(tr.next);
        if (!visited.has(k)) {
          visited.add(k);
          all.push(tr.next);
        }
      }
    }

    const canDrain = (start: State): boolean => {
      let cur: State = start;
      for (let step = 0; step < 30; step++) {
        if (
          (cur.status === 'done' &&
            !cur.contentChanged &&
            cur.analyzedVersion === cur.contentVersion) ||
          (cur.status === 'failed' && !cur.contentChanged)
        ) {
          return true;
        }
        const transitions = nextTransitions(cur, { ...baseCfg, maxTokens: 100 });
        const progress =
          transitions.find((t) => t.action === 'RequeueStale') ??
          transitions.find((t) => t.action === 'RetryDue') ??
          transitions.find((t) => t.action === 'QueueFollowed') ??
          transitions.find((t) => t.action.startsWith('ClaimNext')) ??
          transitions.find((t) => t.action === `WorkerComplete(token=${cur.claimToken})`) ??
          transitions.find((t) => t.action === 'LeaseExpires');
        if (!progress) return false;
        cur = progress.next;
      }
      return false;
    };

    const stuck = all.filter((state) => !canDrain(state));
    expect(stuck).toEqual([]);
  });

  it('finds a counterexample when claim-token fencing is disabled', () => {
    const result = explore({ ...baseCfg, fencing: false });
    expect(result.violation).not.toBeNull();
    expect(result.violation!.reason).toContain('NoZombieOverwrite');
  });

  it('finds a counterexample when content-change requeue fails to reset attempts', () => {
    const result = explore({ ...baseCfg, resetAttemptsOnContentChange: false });
    expect(result.violation).not.toBeNull();
    expect(result.violation!.reason).toContain('BoundedAttempts');
  });
});

describe('design by contract: runtime invariant helpers', () => {
  it('enforces runtime invariants and exhaustiveness checks', () => {
    expect(() => invariant(true, 'ok')).not.toThrow();
    expect(() => invariant(false, 'boom')).toThrow('Invariant violated: boom');
    expect(() => assertNever('bad' as never)).toThrow('Unexpected value: bad');
  });
});
