import { describe, expect, it, vi } from 'vitest';
import { isTransient } from '../../src/lib/errors.js';
import { HttpError } from '../../src/lib/http.js';
import { RequestGate, WaitError } from '../../src/lib/request-gate.js';

const throttled = (ms: number, problem?: string) => async () => {
  throw new HttpError(429, 'slow down', undefined, ms, problem);
};

function setup() {
  let now = Date.UTC(2026, 0, 1, 12);
  const gate = new RequestGate(
    'Source',
    (error) => error.problem === 'local',
    () => now,
  );
  const send = vi.fn(async () => 'sent');
  return { gate, send, advance: (ms: number) => (now += ms) };
}

describe('RequestGate', () => {
  it('sends nothing until the time the server asked for has passed', async () => {
    const { gate, send, advance } = setup();
    const refused = await gate.run(throttled(90_000)).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(WaitError);
    // The stored error must not change from pause to pause; only the time shown does.
    expect((refused as WaitError).message).toBe('Source asked to wait');
    expect((refused as WaitError).detail).toBe('Source asked to wait until 2026-01-01 12:02 UTC');
    // An analysis that meets the pause is retried later, like after any throttled request.
    expect(isTransient(refused)).toBe(true);
    advance(89_999);
    await expect(gate.run(send, 'read')).rejects.toThrow((refused as Error).message);
    expect(send).not.toHaveBeenCalled();
    advance(1);
    expect(await gate.run(send, 'read')).toBe('sent');
  });

  it('pauses only the operation whose own limit was reached', async () => {
    const { gate, send } = setup();
    await expect(gate.run(throttled(60_000, 'local'), 'join')).rejects.toThrow(WaitError);
    await expect(gate.run(send, 'join')).rejects.toThrow(WaitError);
    expect(await gate.run(send, 'read')).toBe('sent');
  });

  it('keeps the longest of overlapping pauses', async () => {
    const { gate, send, advance } = setup();
    const long = gate.run(throttled(60_000)).catch(() => {});
    const short = gate.run(throttled(1000)).catch(() => {});
    await Promise.all([long, short]);
    advance(30_000);
    await expect(gate.run(send)).rejects.toThrow(WaitError);
  });

  it('passes other failures through and keeps sending', async () => {
    const { gate, send } = setup();
    const failure = new HttpError(502, 'bad gateway');
    await expect(gate.run(() => Promise.reject(failure))).rejects.toBe(failure);
    expect(await gate.run(send)).toBe('sent');
  });
});
