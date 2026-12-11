// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { needsServiceCaWait } from '../service-ca.js';

// The wait predicate only: the loop itself is covered by wait-for-file.test.ts. A wrong `true`
// makes a plaintext run block on a path nobody injects; a wrong `false` reintroduces the
// crash-loop a late-injected bundle caused (#377).
const CA = '/etc/sardeenz/service-ca/service-ca.crt';

function cfg(controlPlaneUrl: string, redisUrl: string, serviceCaPath = CA) {
  return { controlPlaneUrl, redisUrl, serviceCaPath };
}

describe('needsServiceCaWait (ADR-041 §6 bounded injection wait)', () => {
  it('does not wait for a plaintext BFF', () => {
    expect(needsServiceCaWait(cfg('http://localhost:3000', 'redis://localhost:6379'))).toBe(false);
  });

  it('waits for the control-plane hop https opt-in', () => {
    expect(
      needsServiceCaWait(cfg('https://sardeenz-control-plane.sardeenz.svc:3000', 'redis://r:6379')),
    ).toBe(true);
  });

  it('waits for a rediss Redis URL even when the control-plane hop is plaintext', () => {
    expect(needsServiceCaWait(cfg('http://localhost:3000', 'rediss://sardeenz-redis:6379'))).toBe(
      true,
    );
    expect(needsServiceCaWait(cfg('http://localhost:3000', 'REDISS://sardeenz-redis:6379'))).toBe(
      true,
    );
  });

  it('never waits when the knob is unset, whatever the opt-ins say', () => {
    expect(
      needsServiceCaWait(cfg('https://sardeenz-control-plane.sardeenz.svc:3000', 'rediss://r:6379', '')),
    ).toBe(false);
    expect(
      needsServiceCaWait(cfg('https://sardeenz-control-plane.sardeenz.svc:3000', 'rediss://r:6379', '  ')),
    ).toBe(false);
  });

  it('does not treat valkeys:// or a redis:// URL with the knob set as an opt-in', () => {
    expect(needsServiceCaWait(cfg('http://localhost:3000', 'valkeys://sardeenz-redis:6379'))).toBe(
      false,
    );
  });
});
