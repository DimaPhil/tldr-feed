const DAY_MS = 86_400_000;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export const isTimeOfDay = (value: string): boolean => TIME.test(value);

export function isTimeZone(value: string): boolean {
  try {
    return Boolean(new Intl.DateTimeFormat('en-US', { timeZone: value }));
  } catch {
    return false;
  }
}

/** What clocks in the zone show at `at`, as if it were UTC. */
function wallClock(at: number, zone: Intl.DateTimeFormat): number {
  const part = Object.fromEntries(
    zone.formatToParts(at).map(({ type, value }) => [type, Number(value)]),
  );
  return Date.UTC(part.year!, part.month! - 1, part.day, part.hour, part.minute, part.second);
}

/**
 * When clocks in the zone show `wall`. A time that comes twice (clocks go back) is the first one;
 * a time that never comes (clocks go forward) is as much later as the clocks skipped.
 */
function instant(wall: number, zone: Intl.DateTimeFormat): number {
  const offsetAt = (at: number) => wallClock(at, zone) - at;
  const before = wall - offsetAt(wall - DAY_MS);
  const after = wall - offsetAt(wall + DAY_MS);
  return wallClock(before, zone) !== wall && wallClock(after, zone) === wall ? after : before;
}

/** The scheduled times around `now`: the last one up to it and the first one after it. */
export function slotsAround(
  times: readonly string[],
  timeZone: string,
  now: number,
): { last: number; next: number } | null {
  if (times.length === 0) return null;
  const zone = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  const midnight = Math.floor(wallClock(now, zone) / DAY_MS) * DAY_MS;
  const slots = [-2, -1, 0, 1, 2]
    .flatMap((day) =>
      times.map((time) => {
        const [hours, minutes] = time.split(':').map(Number);
        return instant(midnight + day * DAY_MS + (hours! * 60 + minutes!) * 60_000, zone);
      }),
    )
    .toSorted((a, b) => a - b);
  return { last: slots.findLast((at) => at <= now)!, next: slots.find((at) => at > now)! };
}
