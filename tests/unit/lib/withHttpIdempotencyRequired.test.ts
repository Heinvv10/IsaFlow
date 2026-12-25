// `required`: a request without a key is refused before anything runs. The default still lets it through.
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sql = vi.hoisted(() => vi.fn());
vi.mock('@/lib/neon', () => ({ sql }));

import { withHttpIdempotency } from '@/lib/idempotency/withHttpIdempotency';

const handler = vi.fn((_req: NextApiRequest, res: NextApiResponse) => { res.status(201).json({ made: true }); });

async function send(options?: { required?: boolean }) {
  const sent: { status?: number; body?: { error?: { message?: string } } } = {};
  const res = {
    statusCode: 200,
    setHeader() { return this; },
    status(code: number) { this.statusCode = code; return this; },
    json(body: object) { Object.assign(sent, { status: this.statusCode, body }); return this; },
  };
  const req = { method: 'POST', headers: {}, body: {}, companyId: 'company', user: { id: 'user' } };
  await withHttpIdempotency('unit', handler, options)(req as never, res as never);
  return sent;
}

describe('a request without a key', () => {
  beforeEach(() => { handler.mockClear(); sql.mockClear(); });

  it('is refused when the route requires one: no handler, no statement, and it says to check, then reload the page', async () => {
    const sent = await send({ required: true });
    expect(sent.status).toBe(422);
    expect(sent.body?.error?.message).toMatch(/nothing was saved this time.*check whether it was already saved.*reload the page/i);
    expect(handler).not.toHaveBeenCalled();
    expect(sql).not.toHaveBeenCalled();
  });

  it.each([[undefined], [{}], [{ required: false }]])('runs the handler by default (%o), without a claim', async (options) => {
    expect((await send(options)).status).toBe(201);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(sql).not.toHaveBeenCalled();
  });
});
