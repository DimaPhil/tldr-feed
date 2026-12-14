import { UserError } from '../lib/errors.js';

/** An on/off setting a source offers per channel, shown on the channel page. */
export interface ChannelToggle {
  key: 'reposts';
  label: string;
  tip: string;
}

/** The declared toggle named `key`; rejects keys the source does not offer. */
export function findToggle(toggles: readonly ChannelToggle[], key: string): ChannelToggle {
  const toggle = toggles.find((candidate) => candidate.key === key);
  if (!toggle) throw new UserError(`Unknown channel option: ${key}`);
  return toggle;
}
