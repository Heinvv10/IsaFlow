// Freeing a claim must never take the place of the handler's answer or error, whatever makes the DELETE fail.
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ freeError: null as unknown }));
vi.mock('@/lib/neon', () => ({
  sql: async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('pg_settings')) return [{ prev: 0 }];
    if (text.includes('INSERT INTO http_idempotency_keys')) return [{ id: 'claim' }];
    if (text.includes('WHERE id = ?::UUID AND company_id') && text.startsWith('DELETE')) throw db.freeError;
    return [];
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
