import { UserError } from '../lib/errors.js';

/** An on/off setting a source offers per channel, shown on the channel page. */
export interface ChannelToggle<K extends string = string> {
  /** camelCase: stored as a JSON key, and the database client camel-cases JSON keys on read. */
  key: K;
  label: string;
  tip: string;
  default: boolean;
}

export type ChannelOptions<K extends string> = Readonly<Record<K, boolean>>;

/**
 * Typed view of a channel's stored options. Storage is loose JSON so declared toggles can come
 * and go: unknown keys are ignored and missing or malformed values take the default.
 */
export function readOptions<K extends string>(
  toggles: readonly ChannelToggle<K>[],
  stored: unknown,
): ChannelOptions<K> {
  const raw: Record<string, unknown> =
    typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>) : {};
  return Object.fromEntries(
    toggles.map((toggle) => {
      const value = raw[toggle.key];
      return [toggle.key, typeof value === 'boolean' ? value : toggle.default];
    }),
  ) as Record<K, boolean>;
}

/** The declared toggle named `key`; rejects keys the source does not offer. */
export function findToggle(toggles: readonly ChannelToggle[], key: string): ChannelToggle {
  const toggle = toggles.find((candidate) => candidate.key === key);
  if (!toggle) throw new UserError(`Unknown channel option: ${key}`);
  return toggle;
}
