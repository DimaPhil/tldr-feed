type LogLevel = 'info' | 'warn' | 'error';

/**
 * Lightweight structured logger. Emits compact `key=value` lines by default, or JSON lines when
 * `LOG_FORMAT=json` is set for production log aggregation.
 */
export function logEvent(
  level: LogLevel,
  event: string,
  fields: Record<string, string | number | boolean | null | undefined> = {},
): void {
  const clean = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (process.env.LOG_FORMAT === 'json') {
    const payload = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      event,
      ...Object.fromEntries(clean),
    });
    console[level](payload);
    return;
  }
  const suffix = clean
    .map(
      ([k, v]) => `${k}=${typeof v === 'string' && /\s/.test(v) ? JSON.stringify(v) : String(v)}`,
    )
    .join(' ');
  console[level](suffix ? `${event} ${suffix}` : event);
}
