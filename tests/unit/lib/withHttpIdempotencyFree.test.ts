// Freeing a claim must never take the place of the handler's answer or error, whatever makes the DELETE fail.
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ freeError: null as unknown, wait: null as Promise<void> | null, noClaim: false }));
vi.mock('@/lib/neon', () => ({
  sql: async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('pg_settings')) return [{ prev: 0 }];
    if (text.includes('INSERT INTO http_idempotency_keys')) return [{ id: 'claim' }];
    if (!text.includes('WHERE id = ?::UUID AND company_id')) return []; // else: the claim's own UPDATE or DELETE
    await db.wait;
    if (text.startsWith('DELETE') && db.freeError) throw db.freeError;
    return db.noClaim ? [] : [{ id: 'claim' }];
  },
}));

import { withHttpIdempotency } from '@/lib/idempotency/withHttpIdempotency';
import { log } from '@/lib/logger';

const failure = (code: string) => Object.assign(new Error(`database ${code}`), { code });

function call(handler: (req: NextApiRequest, res: NextApiResponse) => unknown) {
  const sent: { status?: number; body?: unknown; times: number } = { times: 0 };
  const res = {
    statusCode: 200,
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { Object.assign(sent, { status: this.statusCode, body, times: sent.times + 1 }); return this; },
  };
  const req = {
    headers: { 'idempotency-key': crypto.randomUUID() }, body: {}, companyId: 'company', user: { id: 'user' },
  };
  return { sent, done: Promise.resolve(withHttpIdempotency('unit', handler)(req as never, res as never)) };
}

describe('a claim that cannot be freed', () => {
  const warn = vi.spyOn(log, 'warn');
  beforeEach(() => { warn.mockClear(); });

  it('leaves the refusal the handler sent, and is logged', async () => {
    db.freeError = failure('57014');
    const { sent, done } = call((_req, res) => res.status(409).json({ refused: true }));
    await expect(done).resolves.toBeUndefined();
    expect(sent).toEqual({ status: 409, body: { refused: true }, times: 1 });
    expect(warn).toHaveBeenCalledWith('Idempotency claim not freed', { error: db.freeError, route: 'unit' }, 'idempotency');
  });

  it('is not logged when the transaction is already aborted (25P02): it takes the claim with it', async () => {
    db.freeError = failure('25P02');
    const { sent, done } = call((_req, res) => res.status(503).json({ busy: true }));
    await expect(done).resolves.toBeUndefined();
    expect(sent).toEqual({ status: 503, body: { busy: true }, times: 1 });
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps the error the handler threw, and is logged', async () => {
    db.freeError = failure('57014');
    const thrown = new Error('from the handler');
    await expect(call(() => { throw thrown; }).done).rejects.toBe(thrown);
    expect(warn).toHaveBeenCalledWith('Idempotency claim not freed', { error: db.freeError, route: 'unit' }, 'idempotency');
  });
});

describe('the request waits for its claim', () => {
  beforeEach(() => { db.freeError = null; });
  afterEach(() => { db.wait = null; db.noClaim = false; });

  async function settlesOnlyAfterTheClaim(handler: Parameters<typeof call>[0]) {
    let release!: () => void;
    db.wait = new Promise<void>((resolve) => { release = resolve; });
    let settled = false;
    const done = call(handler).done.finally(() => { settled = true; });
    done.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    release();
    return done;
  }

  it.each([['stored', 201], ['freed', 409]])('until it is %s', async (_how, status) => {
    await settlesOnlyAfterTheClaim((_req, res) => res.status(status).json({ answer: status }));
  });

  it('until it is freed, when the handler threw', async () => {
    const thrown = new Error('from the handler');
    await expect(settlesOnlyAfterTheClaim(() => { throw thrown; })).rejects.toBe(thrown);
  });

  it('fails when there is no claim left to store the answer on', async () => {
    db.noClaim = true;
    await expect(call((_req, res) => res.status(201).json({ made: true })).done).rejects.toThrow('Idempotency claim gone');
  });
});
