import { database, type Sql } from '../db/client.js';
import { UserError } from '../lib/errors.js';
import { logEvent } from '../lib/log.js';
import type { SettingKey } from './definitions.js';
import type { SecretBox } from './secret-box.js';

export interface SettingsReader {
  get(key: SettingKey): Promise<string | null>;
  /** Like `get`, but throws a user-facing error naming the missing setting. */
  require(key: SettingKey, label: string): Promise<string>;
}

/**
 * Secrets that belong to one server: each is forgotten when the address it is sent to moves to
 * another origin, so that it never reaches a server it was not entered for.
 */
const BOUND_SECRETS: Partial<Record<SettingKey, SettingKey>> = {
  showcase_url: 'showcase_ingest_key',
};

/** Scheme, host and port of an address; null without one, or when it cannot be read. */
function originOf(value: string | null): string | null {
  try {
    return value === null ? null : new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * Admin-managed configuration. Values are encrypted at rest and cached in memory;
 * environment defaults apply until a value is saved.
 */
export class SettingsStore implements SettingsReader {
  private readonly db;
  private cache: Map<string, string> | null = null;
  /** Coalesces concurrent cold loads into one DB round trip (critical on Neon). */
  private inflight: { writes: number; promise: Promise<Map<string, string>> } | null = null;
  /** Bumped by every write, so a load that raced one is not cached. */
  private writes = 0;
  private readonly listeners: ((key: SettingKey) => void)[] = [];

  constructor(
    client: Sql,
    private readonly box: SecretBox,
    private readonly defaults: Partial<Record<SettingKey, string>> = {},
  ) {
    this.db = database(client);
  }

  async get(key: SettingKey): Promise<string | null> {
    return (await this.load()).get(key) ?? this.defaults[key] ?? null;
  }

  async require(key: SettingKey, label: string): Promise<string> {
    const value = await this.get(key);
    if (!value) throw new UserError(`${label} is not configured (Admin → Integrations)`);
    return value;
  }

  /** Whether a value is stored (as opposed to an environment default). */
  async isStored(key: SettingKey): Promise<boolean> {
    return (await this.load()).has(key);
  }

  defaultFor(key: SettingKey): string | null {
    return this.defaults[key] ?? null;
  }

  /** Calls `listener` after a setting was saved or cleared, for workers that wait on one. */
  onChange(listener: (key: SettingKey) => void): void {
    this.listeners.push(listener);
  }

  /**
   * Saves a value. Returns the settings this cleared: the secret bound to an address that now
   * has another origin (`BOUND_SECRETS`), which has to be entered again for the new one.
   */
  async set(key: SettingKey, value: string): Promise<SettingKey[]> {
    // First, so that no reader ever finds the new address next to the old secret.
    const cleared = await this.unbind(key, value);
    const sealed = this.box.encrypt(value);
    await this.db
      .insertInto('settings')
      .values({ key, value: sealed })
      .onConflict((conflict) =>
        conflict.column('key').doUpdateSet(({ ref, fn }) => ({
          value: ref('excluded.value'),
          updatedAt: fn<Date>('now'),
        })),
      )
      .execute();
    this.changed(key);
    return cleared;
  }

  /** Removes a stored value, so its default applies again; returns what else this cleared. */
  async clear(key: SettingKey): Promise<SettingKey[]> {
    const cleared = await this.unbind(key, this.defaultFor(key));
    await this.remove(key);
    return cleared;
  }

  /** Forgets the secret bound to `key` when its address moves from one origin to another. */
  private async unbind(key: SettingKey, next: string | null): Promise<SettingKey[]> {
    const secret = BOUND_SECRETS[key];
    if (!secret) return [];
    const [previous, stored] = await Promise.all([this.get(key), this.isStored(secret)]);
    // The first address a secret gets is the one it was entered for.
    if (!stored || !previous || originOf(previous) === originOf(next)) return [];
    await this.remove(secret);
    return [secret];
  }

  private async remove(key: SettingKey): Promise<void> {
    await this.db.deleteFrom('settings').where('key', '=', key).execute();
    this.changed(key);
  }

  private changed(key: SettingKey): void {
    this.writes++;
    this.cache = null;
    for (const listener of this.listeners) listener(key);
  }

  private load(): Promise<Map<string, string>> {
    if (this.cache) return Promise.resolve(this.cache);
    if (this.inflight && this.inflight.writes === this.writes) return this.inflight.promise;
    const writes = this.writes;
    const promise = this.db
      .selectFrom('settings')
      .select(['key', 'value'])
      .execute()
      .then((rows) => {
        const values = new Map(rows.flatMap((row) => this.open(row.key, row.value)));
        // A write during the query may be missing from its result: use it once, reload next time.
        if (writes === this.writes) this.cache = values;
        return values;
      })
      .finally(() => {
        if (this.inflight?.promise === promise) this.inflight = null;
      });
    this.inflight = { writes, promise };
    return promise;
  }

  /** A value sealed with a different key (e.g. a lost key file) reads as unset. */
  private open(key: string, sealed: string): [string, string][] {
    try {
      return [[key, this.box.decrypt(sealed)]];
    } catch {
      logEvent('warn', 'settings.decryptFailed', { key });
      return [];
    }
  }
}
