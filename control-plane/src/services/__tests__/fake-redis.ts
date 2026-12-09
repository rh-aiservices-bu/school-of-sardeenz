// A shared in-memory Redis stand-in for the catalog read-model tests (#404). One fake for every
// service test that needs get/set/del/scan; the clock is injected so TTL expiry is provable without
// sleeping. Supports exactly the commands the catalog read model uses.
import type { Redis } from '../../clients/redis.js';

export interface FakeRedisEntry {
  value: string;
  expiresAt?: number;
}

export interface FakeRedis {
  client: Redis;
  /** Advance the fake clock; expired keys disappear on the next access/scan. */
  advance(ms: number): void;
  get raw(): Map<string, FakeRedisEntry>;
  /** Every command issued through the client, in order (`get:<key>`, `set:<key>`, …). */
  readonly commands: string[];
}

export function createFakeRedis(): FakeRedis {
  let now = 0;
  const store = new Map<string, FakeRedisEntry>();
  const commands: string[] = [];

  const live = (key: string): FakeRedisEntry | undefined => {
    const e = store.get(key);
    if (e && e.expiresAt !== undefined && e.expiresAt <= now) {
      store.delete(key);
      return undefined;
    }
    return e;
  };

  const client = {
    get: (key: string) => {
      commands.push(`get:${key}`);
      return Promise.resolve(live(key)?.value ?? null);
    },
    set: (key: string, value: string, ...args: unknown[]) => {
      commands.push(`set:${key}`);
      let expiresAt: number | undefined;
      let nx = false;
      for (let i = 0; i < args.length; i++) {
        const arg = String(args[i]).toUpperCase();
        if (arg === 'EX') {
          expiresAt = now + Number(args[++i]) * 1000;
        } else if (arg === 'PX') {
          expiresAt = now + Number(args[++i]);
        } else if (arg === 'NX') {
          nx = true;
        }
      }
      if (nx && live(key)) return Promise.resolve(null);
      store.set(key, { value, ...(expiresAt !== undefined ? { expiresAt } : {}) });
      return Promise.resolve('OK');
    },
    del: (...keys: string[]) => {
      commands.push(`del:${keys.join(',')}`);
      let removed = 0;
      for (const key of keys) {
        if (live(key) && store.delete(key)) removed++;
      }
      return Promise.resolve(removed);
    },
    scan: (_cursor: string, _match: string, pattern: string) => {
      commands.push(`scan:${pattern}`);
      const re = new RegExp(
        `^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`,
      );
      return Promise.resolve(['0', [...store.keys()].filter((k) => live(k) && re.test(k))] as [
        string,
        string[],
      ]);
    },
  } as unknown as Redis;

  return {
    client,
    advance(ms: number) {
      now += ms;
    },
    get raw() {
      return store;
    },
    commands,
  };
}
