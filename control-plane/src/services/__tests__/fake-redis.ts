// A shared in-memory Redis stand-in for the catalog read-model tests (#404). One fake for every
// service test that needs get/set/del/scan/eval; the clock is injected so TTL expiry is provable
// without sleeping. Supports exactly the commands the catalog read model uses.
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
}

export function createFakeRedis(): FakeRedis {
  let now = 0;
  const store = new Map<string, FakeRedisEntry>();

  const live = (key: string): FakeRedisEntry | undefined => {
    const e = store.get(key);
    if (e && e.expiresAt !== undefined && e.expiresAt <= now) {
      store.delete(key);
      return undefined;
    }
    return e;
  };

  // The module store's ownership mutations arrive as scripts. Each marker is dispatched to a handler
  // with the same semantics, executed synchronously — the store is already changed when the promise
  // resolves, so no other operation can interleave between a check and its write (the atomicity the
  // real Redis scripts get from running server-side in one step).
  const SCRIPT_MARKER = /-- sardeenz:catalog-import\/([a-z]+)/;
  const evalScript = (script: string, numKeys: number, ...args: unknown[]): Promise<unknown> => {
    const name = SCRIPT_MARKER.exec(script)?.[1];
    const keys = args.slice(0, numKeys).map((key) => String(key));
    const argv = args.slice(numKeys).map((arg) => String(arg));
    switch (name) {
      case 'renew': {
        const claim = live(keys[0]);
        if (claim?.value !== argv[0]) return Promise.resolve(0);
        claim.expiresAt = now + Number(argv[1]);
        const status = live(keys[1]);
        if (status) {
          let state: unknown;
          try {
            const decoded: unknown = JSON.parse(status.value);
            if (decoded && typeof decoded === 'object' && 'state' in decoded) {
              state = decoded.state;
            }
          } catch {
            state = undefined;
          }
          if (state === 'IMPORTING') status.expiresAt = now + Number(argv[1]);
        }
        return Promise.resolve(1);
      }
      case 'progress': {
        if (live(keys[0])?.value !== argv[0]) return Promise.resolve(0);
        store.set(keys[1], { value: argv[1], expiresAt: now + Number(argv[2]) });
        return Promise.resolve(1);
      }
      case 'fail': {
        if (live(keys[0])?.value !== argv[0]) return Promise.resolve(0);
        store.set(keys[1], { value: argv[1] });
        store.delete(keys[0]);
        return Promise.resolve(1);
      }
      case 'release': {
        if (live(keys[0])?.value !== argv[0]) return Promise.resolve(0);
        store.delete(keys[0]);
        store.delete(keys[1]);
        return Promise.resolve(1);
      }
      case 'revoke': {
        const owner = live(keys[0])?.value;
        if (argv[0] === '' ? owner !== undefined : owner !== argv[0]) return Promise.resolve(0);
        store.delete(keys[0]);
        store.delete(keys[1]);
        return Promise.resolve(1);
      }
      default:
        return Promise.reject(new Error(`fake Redis: unknown script ${String(name)}`));
    }
  };

  const client = {
    get: (key: string) => Promise.resolve(live(key)?.value ?? null),
    eval: evalScript,
    set: (key: string, value: string, ...args: unknown[]) => {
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
      let removed = 0;
      for (const key of keys) {
        if (live(key) && store.delete(key)) removed++;
      }
      return Promise.resolve(removed);
    },
    pexpire: (key: string, ms: number) => {
      const e = live(key);
      if (!e) return Promise.resolve(0);
      e.expiresAt = now + Number(ms);
      return Promise.resolve(1);
    },
    scan: (_cursor: string, _match: string, pattern: string) => {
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
    advance: (ms: number) => {
      now += ms;
    },
    get raw() {
      return store;
    },
  };
}
