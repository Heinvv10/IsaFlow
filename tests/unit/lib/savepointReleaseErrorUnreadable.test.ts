/**
 * #1967: a RELEASE SAVEPOINT that fails after a SUCCESSFUL rollback must leave the
 * transaction usable, even when the release's rejection value cannot be read.
 *
 * The release error used to be formatted inline (`err.message` / `String(err)`). A
 * value whose message getter, toString or Symbol.toPrimitive throws, or a revoked
 * Proxy, made that read throw. The throw escaped the release catch into the rollback
 * catch, which marked the transaction unusable as if the rollback had failed. Every
 * later query then failed with a false "rollback failed" cause.
 *
 * Covers both sites: withSavepoint (transaction.ts) and sql.transaction's batch
 * savepoint (sql.ts).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { withSavepoint, sql } from '@/lib/neon';
import { als, assertTxUsable } from '@/lib/als';
import { log } from '@/lib/logger';

interface FakeCtx {
  client: { query: ReturnType<typeof vi.fn> };
  userId: string;
  claims: Record<string, unknown>;
  txUnusable?: string;
}

const ORIGINAL = 'insert or update on table "x" violates foreign key constraint';

/** Rejection values whose formatting throws. */
const unreadable: Array<[string, () => unknown]> = [
  ['an Error whose message getter throws', () => {
    const e = new Error('x');
    Object.defineProperty(e, 'message', { get() { throw new Error('getter'); } });
    return e;
  }],
  ['an object whose toString throws', () => ({ toString() { throw new Error('toString'); } })],
  ['an object whose Symbol.toPrimitive throws', () => ({ [Symbol.toPrimitive]() { throw new Error('prim'); } })],
  ['a null-prototype object', () => Object.create(null)],
  ['a revoked Proxy', () => { const p = Proxy.revocable({}, {}); p.revoke(); return p.proxy; }],
];

/** Enter a request context whose RELEASE fails with `releaseRejects()` once a rollback has run. */
function enter(releaseRejects: () => unknown, boomText?: string): FakeCtx {
  let rolledBack = false;
  const ctx: FakeCtx = {
    client: {
      query: vi.fn(async (text: string) => {
        if (text.startsWith('ROLLBACK TO SAVEPOINT')) { rolledBack = true; return { rows: [] }; }
        if (text.startsWith('RELEASE SAVEPOINT') && rolledBack) throw releaseRejects();
        if (boomText !== undefined && text === boomText) throw new Error(ORIGINAL);
        return { rows: [] };
      }),
    },
    userId: 'u1',
    claims: {},
  };
  als.enterWith(ctx as unknown as Parameters<typeof als.enterWith>[0]);
  return ctx;
}

beforeEach(() => { vi.clearAllMocks(); });

describe('withSavepoint: an unreadable RELEASE error after a good rollback', () => {
  it.each(unreadable)('%s leaves the transaction usable and rethrows the original', async (_label, make) => {
    const ctx = enter(make);
    await expect(
      withSavepoint('sp_rel', async () => { throw new Error(ORIGINAL); }),
    ).rejects.toThrow(ORIGINAL);

    expect(ctx.txUnusable).toBeUndefined();
    expect(() => assertTxUsable()).not.toThrow();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('RELEASE SAVEPOINT failed'),
      expect.objectContaining({ savepoint: 'sp_rel', error: expect.any(String) }),
      'DB',
    );
  });
});

describe('sql.transaction: an unreadable RELEASE error after a good batch rollback', () => {
  it.each(unreadable)('%s leaves the transaction usable and rethrows the original', async (_label, make) => {
    const ctx = enter(make, 'boom');
    await expect(
      sql.transaction([{ text: 'boom', values: [] }] as never),
    ).rejects.toThrow(ORIGINAL);

    expect(ctx.txUnusable).toBeUndefined();
    expect(() => assertTxUsable()).not.toThrow();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('RELEASE SAVEPOINT failed'),
      expect.objectContaining({ error: expect.any(String) }),
      'DB',
    );
  });
});

describe('a readable RELEASE error is logged as it reads, as before (#1967 round 5)', () => {
  it('a non-string message is kept as it is: withSavepoint and sql.transaction', async () => {
    const message = { sqlstate: '08006', detail: 'kept' };
    const make = () => { const e = new Error('x'); Object.defineProperty(e, 'message', { value: message }); return e; };
    enter(make);
    await withSavepoint('sp_raw', async () => { throw new Error(ORIGINAL); }).catch(() => undefined);
    enter(make, 'boom');
    await sql.transaction([{ text: 'boom', values: [] }] as never).catch(() => undefined);
    const errors = vi.mocked(log.warn).mock.calls.map((c) => (c[1] as { error: unknown }).error);
    expect(errors).toEqual([message, message]);
  });
});
