/**
 * #1967: routeAdminPool's connect-timeout classifier reads the error once and never throws, and classifies every READABLE
 * value as master's `err instanceof Error && RE.test(err.message)` did (RegExp.test stringifies a non-string message).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ reject: null as unknown }));
vi.mock('pg', () => {
  class Pool { on() { return this; } async connect() { throw h.reject; } }
  return { default: { Pool } };
});
vi.mock('@/lib/pgTypes', () => ({}));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { routeAdminTx, RouteAdminPoolTimeoutError } from '@/lib/auth/routeAdminPool';

beforeEach(() => { vi.stubEnv('MIGRATION_ADMIN_DATABASE_URL', 'postgresql://x@127.0.0.1:1/none'); });

const withMessage = (m: unknown) => { const e = new Error('x'); (e as { message: unknown }).message = m; return e; };
const cases: Array<[string, unknown]> = [
  ['string message', withMessage('timeout exceeded when trying to connect')],
  ['String object message', withMessage(new String('timeout exceeded when trying to connect'))],
  ['array message', withMessage(['connection timeout'])],
  ['object message with toString', withMessage({ toString: () => 'connection timeout' })],
];

describe('isConnectTimeout on readable Errors, including non-string messages', () => {
  for (const [name, err] of cases) {
    it(`${name} is a RouteAdminPoolTimeoutError`, async () => {
      h.reject = err;
      const got = await routeAdminTx('L', async () => 1).catch((e: unknown) => e);
      expect(got instanceof RouteAdminPoolTimeoutError, name).toBe(true);
    });
  }
});

describe('isConnectTimeout on a Symbol message', () => {
  it('is no timeout (master\'s RegExp.test threw on it); the caller gets its own error back', async () => {
    const e = new Error('x');
    Object.defineProperty(e, 'message', { value: Symbol('connection timeout') });
    h.reject = e;
    const got = await routeAdminTx('L', async () => 1).catch((x: unknown) => x);
    expect(got === e).toBe(true);
  });
});

describe('isConnectTimeout reads the message once', () => {
  it('a getter that throws first and then says "connection timeout" is not a timeout; the caller gets it back', async () => {
    let reads = 0;
    const e = new Error('x');
    Object.defineProperty(e, 'message', { get() { reads += 1; if (reads === 1) throw new Error('first'); return 'connection timeout'; } });
    h.reject = e;
    const got = await routeAdminTx('L', async () => 1).catch((x: unknown) => x);
    expect(got === e).toBe(true);
  });
});

describe('isConnectTimeout on a value it cannot even ask instanceof of', () => {
  it('a revoked Proxy is not a timeout, and the caller gets it back', async () => {
    const p = Proxy.revocable({}, {}); p.revoke();
    h.reject = p.proxy;
    const got = await routeAdminTx('L', async () => 1).catch((x: unknown) => [x]);
    expect((got as unknown[])[0] === p.proxy).toBe(true);
  });
});

describe('isConnectTimeout on an unreadable message', () => {
  it('is not a timeout, and the caller gets the original error back', async () => {
    const e = new Error('x');
    Object.defineProperty(e, 'message', { get() { throw new Error('getter'); } });
    h.reject = e;
    const got = await routeAdminTx('L', async () => 1).catch((x: unknown) => x);
    expect(got === e).toBe(true);
  });
});
