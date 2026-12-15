/**
 * #1967, the neighbours of the RELEASE fix: reading an unreadable thrown value on a
 * rollback path must never throw.
 *
 * - withTransaction (request and pool paths) and sql.transaction (pool path) log the
 *   error before rethrowing it. A throwing read there replaced the caller's error
 *   with the formatting error.
 * - markTxUnusable formats the original error. A throwing read there was swallowed
 *   before the context was marked, so a really failed ROLLBACK TO SAVEPOINT left the
 *   transaction looking usable, and the next query got a bare 25P02.
 *
 * Found by the #1967 review and breaker rounds.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { withTransaction, withSavepoint, sql, getPoolForTests } from '@/lib/neon';
import { als, assertTxUsable } from '@/lib/als';
import { TransactionRefusal } from '@/lib/transactionRefusal';
import { log } from '@/lib/logger';
import pg from 'pg';
import { runInNewContext } from 'node:vm';

// The pool path, without a database: the pool is built (it never connects on its own) and its connect() hands out a scripted client.
// Not by mocking a module under src/lib/neon, which R-184 refuses (neonModuleShape.test.ts).
vi.stubEnv('DATABASE_URL', 'postgres://nobody@127.0.0.1:1/none');
const poolClient = { query: vi.fn(), release: vi.fn() };
vi.spyOn(pg.Pool.prototype, 'connect').mockImplementation((async () => poolClient) as never);

const unreadable: Array<[string, () => unknown]> = [
  ['an Error whose message getter throws', () => {
    const e = new Error('ORIGINAL');
    Object.defineProperty(e, 'message', { get() { throw new Error('GETTER'); } });
    return e;
  }],
  ['an object whose toString throws', () => ({ toString() { throw new Error('toString'); } })],
  ['a null-prototype object', () => Object.create(null)],
  ['a revoked Proxy', () => { const p = Proxy.revocable({}, {}); p.revoke(); return p.proxy; }],
];

const enterRequest = (query: (t: string) => Promise<unknown>) => {
  const ctx: { client: { query: ReturnType<typeof vi.fn> }; userId: string; claims: object; txUnusable?: string } = {
    client: { query: vi.fn(query) }, userId: 'u1', claims: {},
  };
  als.enterWith(ctx as never);
  return ctx;
};

/** What a call rejected with, by identity: boxed, because resolving a promise with a revoked Proxy reads its `then` and throws. */
const rejection = async (p: Promise<unknown>): Promise<[unknown]> => {
  try { await p; } catch (e) { return [e]; }
  throw new Error('expected a rejection');
};

beforeEach(() => {
  vi.clearAllMocks();
  poolClient.query.mockImplementation(async () => ({ rows: [] }));
});

describe('the caller gets its own error back, however unreadable', () => {
  it.each(unreadable)('withTransaction, request path: %s', async (_l, make) => {
    enterRequest(async () => ({ rows: [] }));
    const orig = make();
    expect((await rejection(withTransaction(async () => { throw orig; })))[0] === orig).toBe(true);
    expect(log.error).toHaveBeenCalledWith(expect.any(String), expect.any(Object), 'DB');
  });

  it.each(unreadable)('withTransaction, pool path: %s', async (_l, make) => {
    als.enterWith(undefined as never);
    const orig = make();
    expect((await rejection(withTransaction(async () => { throw orig; })))[0] === orig).toBe(true);
    expect(poolClient.release).toHaveBeenCalledWith(false);
  });

  it.each(unreadable)('sql.transaction, pool path: %s', async (_l, make) => {
    als.enterWith(undefined as never);
    const orig = make();
    poolClient.query.mockImplementation(async (t: string) => { if (t === 'boom') throw orig; return { rows: [] }; });
    expect((await rejection(sql.transaction([{ text: 'boom', values: [] }] as never)))[0] === orig).toBe(true);
    expect(log.error).toHaveBeenCalledWith(expect.any(String), expect.any(Object), 'DB');
  });

  it('a TransactionRefusal still logs at info with its message', async () => {
    als.enterWith(undefined as never);
    const refusal = new TransactionRefusal('not allowed');
    expect((await rejection(withTransaction(async () => { throw refusal; })))[0] === refusal).toBe(true);
    expect(log.info).toHaveBeenCalledWith(expect.any(String), { refusal: 'not allowed' }, 'DB');
    expect(log.error).not.toHaveBeenCalled();
  });
});

describe('what the rollback log keeps', () => {
  it('an Error logs its message', async () => {
    als.enterWith(undefined as never);
    await rejection(withTransaction(async () => { throw new Error('dup key'); }));
    expect(log.error).toHaveBeenCalledWith(expect.any(String), { message: 'dup key' }, 'DB');
  });

  it('a non-Error rejection is logged as itself, nested Error and all: withTransaction and sql.transaction', async () => {
    als.enterWith(undefined as never);
    const inner = new Error('INNER');
    const orig = { code: '23505', detail: 'dup key', cause: inner };
    await rejection(withTransaction(async () => { throw orig; }));
    poolClient.query.mockImplementation(async (t: string) => { if (t === 'boom') throw orig; return { rows: [] }; });
    await rejection(sql.transaction([{ text: 'boom', values: [] }] as never));
    expect(log.error).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(log.error).mock.calls) {
      expect(Object.keys(call[1] as object)).toEqual(['error']);
      expect((call[1] as { error: unknown }).error === orig).toBe(true);
    }
  });

  it('an Error whose message is not a string logs that message as it is', async () => {
    als.enterWith(undefined as never);
    const e = new Error('x');
    Object.defineProperty(e, 'message', { value: { code: 'X1' } });
    await rejection(withTransaction(async () => { throw e; }));
    expect(log.error).toHaveBeenCalledWith(expect.any(String), { message: { code: 'X1' } }, 'DB');
  });

  it('a TransactionRefusal whose message cannot be read still comes back and logs at info', async () => {
    als.enterWith(undefined as never);
    const refusal = new TransactionRefusal('x');
    Object.defineProperty(refusal, 'message', { get() { throw new Error('GETTER'); } });
    expect((await rejection(withTransaction(async () => { throw refusal; })))[0] === refusal).toBe(true);
    expect(log.info).toHaveBeenCalledWith(expect.any(String), { refusal: expect.any(String) }, 'DB');
    expect(log.error).not.toHaveBeenCalled();
  });
});

describe('an unreadable ROLLBACK TO SAVEPOINT error still marks the tx', () => {
  it.each(unreadable)('withSavepoint: %s', async (_l, make) => {
    const ctx = enterRequest(async (t) => { if (t.startsWith('ROLLBACK TO')) throw make(); return { rows: [] }; });
    const orig = new Error('ORIGINAL');
    expect((await rejection(withSavepoint('sp', async () => { throw orig; })))[0] === orig).toBe(true);
    expect(ctx.txUnusable).toContain('ORIGINAL');
    expect(() => assertTxUsable()).toThrow(/unusable/i);
  });
});

describe('a failed ROLLBACK TO SAVEPOINT still marks the tx, however unreadable the original', () => {
  it.each(unreadable)('withSavepoint: %s', async (_l, make) => {
    const ctx = enterRequest(async (t) => { if (t.startsWith('ROLLBACK TO')) throw new Error('rb failed'); return { rows: [] }; });
    const orig = make();
    expect((await rejection(withSavepoint('sp', async () => { throw orig; })))[0] === orig).toBe(true);
    expect(ctx.txUnusable).toContain('rb failed');
    expect(() => assertTxUsable()).toThrow(/unusable/i);
  });

  it.each(unreadable)('sql.transaction batch: %s', async (_l, make) => {
    const orig = make();
    const ctx = enterRequest(async (t) => {
      if (t.startsWith('ROLLBACK TO')) throw new Error('rb failed');
      if (t === 'boom') throw orig;
      return { rows: [] };
    });
    expect((await rejection(sql.transaction([{ text: 'boom', values: [] }] as never)))[0] === orig).toBe(true);
    expect(ctx.txUnusable).toContain('rb failed');
  });
});

describe('the pool error listener (#1967 round 5)', () => {
  it.each(unreadable)('does not throw on %s', (_l, make) => {
    expect(() => getPoolForTests().emit('error', make())).not.toThrow();
    expect(vi.mocked(log.warn).mock.calls.map((c) => [c[0], Object.keys(c[1] as object), c[2]]))
      .toEqual([['pg pool background error', ['message'], 'DB']]);
  });

  it.each<[string, () => unknown, unknown]>([
    ['an Error', () => new Error('socket hang up'), 'socket hang up'],
    ['another realm\'s Error', () => runInNewContext('new Error("socket hang up")'), 'socket hang up'],
    ['a plain object with a message', () => ({ message: 'conn reset', code: 'ECONNRESET' }), 'conn reset'],
    ['a string', () => 'socket hang up', undefined],
  ])('logs %s as a bare err.message did', (_l, make, expected) => {
    getPoolForTests().emit('error', make());
    expect(log.warn).toHaveBeenCalledWith('pg pool background error', { message: expected }, 'DB');
  });
});

describe('markTxUnusable logs the original and rollback messages as they read (#1967 round 5)', () => {
  it('a non-string message is kept as it is', async () => {
    const message = { sqlstate: '23505' };
    const orig = new Error('x');
    Object.defineProperty(orig, 'message', { value: message });
    enterRequest(async (t) => { if (t.startsWith('ROLLBACK TO')) throw new Error('rb failed'); return { rows: [] }; });
    await withSavepoint('sp', async () => { throw orig; }).catch(() => undefined);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('ROLLBACK TO SAVEPOINT failed'), { cause: message, rollbackError: 'rb failed' }, 'DB');
  });
});

describe('markTxUnusable reads each error once (#1967 round 10)', () => {
  it('an unreadable original is marked and logged, and the text and the log agree', async () => {
    let reads = 0;
    const orig = new Error('x');
    Object.defineProperty(orig, 'message', { get() { reads += 1; if (reads === 1) throw new Error('first'); return 'SECOND'; } });
    const ctx = enterRequest(async (t) => { if (t.startsWith('ROLLBACK TO')) throw new Error('rb failed'); return { rows: [] }; });
    await withSavepoint('sp', async () => { throw orig; }).catch(() => undefined);
    expect(reads).toBe(1);
    expect(ctx.txUnusable).not.toContain('SECOND');
    const call = vi.mocked(log.error).mock.calls.find((c) => String(c[0]).includes('marked unusable'));
    expect(call?.[1]).toEqual({ cause: expect.any(String), rollbackError: 'rb failed' });
    expect(ctx.txUnusable).toContain(String((call?.[1] as { cause: string }).cause));
  });
});
