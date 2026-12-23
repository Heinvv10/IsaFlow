/**
 * The whole live cron run (route + services) against an in-memory stand-in for the two pools: one
 * subscription's error does not stop the others, an infrastructure error still stops the run, and a
 * debit whose answer is unknown is never sent again. The SQL predicates are proven on real Postgres in
 * tests/integration/subscription-charge-run-isolation.int.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
type Charge = {
  id: string; company_id: string; subscription_id: string; period_start: string; period_end: string;
  status: string; attempt_count: number; last_attempt_at: number | null; external_reference: string;
};

const h = vi.hoisted(() => ({
  subs: [] as Array<{ n: number; periodEnd: string | number }>,
  charges: [] as Array<Record<string, unknown>>,
  /** Return an error to have that statement fail. */
  fail: (_text: string, _values: unknown[]): Error | null => null,
  charge: vi.fn(),
  verify: vi.fn(async () => ({ status: 'pending' })),
  error: vi.fn(),
  pastDue: [] as string[],
}));

const charges = () => h.charges as unknown as Charge[];

function run(strings: TemplateStringsArray, ...values: unknown[]): Promise<Row[]> {
  const text = strings.join('?').replace(/\s+/g, ' ');
  const failure = h.fail(text, values);
  if (failure) return Promise.reject(failure);
  const byId = () => charges().find((c) => values.includes(c.id));

  if (text.includes("AND status = 'submitted' AND subscription_id IS NOT NULL")) {
    return Promise.resolve(charges().filter((c) => c.status === 'submitted').map((c) => ({ ...c, paystack_reference: c.external_reference })));
  }
  if (text.includes('SET verifying_at = now()')) return Promise.resolve([{ id: 'claimed' }]);
  if (text.includes('FROM subscriptions s JOIN plans p')) {
    return Promise.resolve(h.subs.map((s) => ({
      company_id: `co-${s.n}`, subscription_id: `sub-${s.n}`, plan_id: 'p', billing_cycle: 'monthly',
      current_period_start: new Date('2026-04-01'), current_period_end: new Date(s.periodEnd),
      discount_percent: 0, monthly_price_cents: 1000 * s.n, annual_price_cents: 10000,
    })));
  }
  if (text.includes('SELECT id FROM subscription_charges')) {
    return Promise.resolve(charges().filter((c) => values.includes(c.subscription_id) && c.status !== 'cancelled'));
  }
  if (text.includes('SELECT id FROM subscription_mandates')) return Promise.resolve([{ id: 'm' }]);
  if (text.includes('INSERT INTO subscription_charges')) {
    const [company_id, subscription_id, , period_start, period_end, , external_reference] = values as string[];
    charges().push({
      id: `ch-${subscription_id!.slice(4)}`, company_id: company_id!, subscription_id: subscription_id!,
      period_start: period_start!, period_end: period_end!, external_reference: external_reference!,
      status: 'queued', attempt_count: 0, last_attempt_at: null,
    });
    return Promise.resolve([]);
  }
  if (text.includes('above_mandate_ceiling')) {
    const freshOnly = text.includes("c.status = 'queued' AND c.attempt_count = 0");
    return Promise.resolve(charges()
      .filter((c) => c.attempt_count < 3
        && ((c.status === 'queued' && (!freshOnly || c.attempt_count === 0)) || c.status === 'failed'))
      .map((c) => ({
        ...c, mandate_id: 'm', amount_cents: '1000', paystack_reference: c.external_reference,
        paystack_authorization_code: 'AUTH', mandate_status: 'active', above_mandate_ceiling: false,
        user_email: 'payer@example.test',
      })));
  }
  if (text.includes('count(*)::int AS count')) return Promise.resolve([{ count: 0 }]);
  if (text.includes('attempt_count = attempt_count + 1')) {
    const c = byId();
    if (!c || !values.includes(c.status) || !values.includes(c.attempt_count)) return Promise.resolve([]);
    c.attempt_count += 1;
    c.last_attempt_at = Date.now();
    if (text.includes('paystack_reference = COALESCE') && values[0]) c.external_reference = values[0] as string;
    if (text.includes("SET status = 'queued'")) c.status = 'queued';
    return Promise.resolve([{ attempt_count: c.attempt_count }]);
  }
  if (text.includes('INSERT INTO paystack_payment_requests')) return Promise.resolve([{ id: 'pr' }]);
  if (text.includes('UPDATE subscription_charges SET status = ?, settled_at')) {
    const c = byId();
    if (c) c.status = values[0] as string;
    return Promise.resolve(c ? [{ id: c.id }] : []);
  }
  if (text.includes("THEN 'cancelled' ELSE 'failed' END")) {
    const c = byId();
    if (c) c.status = 'failed';
    return Promise.resolve(c ? [{ id: c.id, attempt_count: c.attempt_count }] : []);
  }
  if (text.includes("SET status = 'past_due'")) h.pastDue.push(values[0] as string);
  return Promise.resolve([]); // resolver, void, close-out, period and past_due writes
}

vi.mock('@/lib/neon', () => ({ sql: (s: TemplateStringsArray, ...v: unknown[]) => run(s, ...v) }));
vi.mock('@/lib/auth/migrationAdminPool', () => ({
  migrationAdminSqlTx: async (_label: string, fn: (tx: unknown) => Promise<unknown>) => fn(run),
}));
vi.mock('@/lib/logger', () => {
  const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { log: { ...quiet, error: h.error }, apiLogger: quiet, logger: quiet };
});
vi.mock('@/modules/billing/services/paystackClient', () => ({
  chargeAuthorization: h.charge,
  verifyTransaction: h.verify,
}));

import cronRoute from '../../../../pages/api/cron/subscription-charges';
import { PaystackRefusal } from '@/modules/billing/services/paystackRefusal';

const KEY = crypto.randomUUID();

async function cron() {
  const out = { statusCode: 200, body: undefined as unknown };
  const res = {
    get statusCode() { return out.statusCode; },
    set statusCode(c: number) { out.statusCode = c; },
    status(c: number) { out.statusCode = c; return res; },
    json(b: unknown) { out.body = b; return res; },
    setHeader() { return res; },
    getHeader() { return undefined; },
    end() { return res; },
  };
  await (cronRoute as unknown as (q: unknown, s: unknown) => Promise<unknown>)(
    { method: 'POST', headers: { 'x-cron-secret': KEY }, socket: {}, query: {}, body: {}, url: '/api/cron/subscription-charges' }, res);
  type Phase = Record<string, unknown>;
  const body = out.body as { data?: { generated: Phase; ran: Phase }; error?: { details?: { generated: Phase; ran: Phase } } };
  const result = body.data ?? body.error?.details;
  return { status: out.statusCode, generated: result?.generated, ran: result?.ran };
}

/** Subscription ids debited so far, one entry per Paystack call. */
const debited = () => h.charge.mock.calls.map((c) => `sub-${(c[0] as { metadata: { subscription_charge_id: string } }).metadata.subscription_charge_id.slice(3)}`);
const chargeOf = (n: number) => charges().find((c) => c.id === `ch-${n}`)!;
const pgError = (code: string) => Object.assign(new Error(`pg ${code} detail: payer@example.test`), { code });
const failOn = (match: string, value: string, error: Error) => {
  h.fail = (text, values) => (text.includes(match) && values.includes(value) ? error : null);
};
const failureLines = () => h.error.mock.calls.filter((c) => (c[1] as { key?: string })?.key === 'billing.charge_run_subscription_failed').map((c) => c[1]);

beforeEach(() => {
  process.env.CRON_SECRET = KEY;
  h.subs = [1, 2, 3].map((n) => ({ n, periodEnd: new Date(Date.now() - 86_400_000).toISOString() }));
  h.charges = [];
  h.fail = () => null;
  h.pastDue = [];
  h.error.mockClear();
  h.verify.mockClear();
  h.charge.mockReset().mockImplementation(async (i: { reference: string }) => ({ status: 'success', reference: i.reference }));
});

describe('one subscription fails on its own', () => {
  it.each([
    ['its insert', 'INSERT INTO subscription_charges', 'sub-2', '23505'],
    ['its planning query', 'SELECT id FROM subscription_charges', 'sub-2', '22008'],
  ])('%s: the others are still charged, once, and the run reports the failure', async (_what, match, value, code) => {
    failOn(match, value, pgError(code));

    const first = await cron();
    expect(debited()).toEqual(['sub-1', 'sub-3']);
    expect(first.status).toBe(500);
    expect(first.generated).toMatchObject({ planned: 3, created: 2, failed: 1, failures: [{ subscriptionId: 'sub-2', code }] });
    expect(failureLines()).toEqual([expect.objectContaining({ subscriptionId: 'sub-2', code })]);
    expect(JSON.stringify(failureLines())).not.toContain('payer@example.test');

    await cron();
    expect(debited()).toEqual(['sub-1', 'sub-3']);
  });

  it('an unreadable period end is that subscription\'s failure', async () => {
    h.subs[1]!.periodEnd = -Infinity;
    const r = await cron();
    expect(debited()).toEqual(['sub-1', 'sub-3']);
    expect(r.status).toBe(500);
    expect(r.generated).toMatchObject({ failures: [{ subscriptionId: 'sub-2', code: 'invalid_period_end' }] });
  });

  it('a held row at the attempt claim does not stop the other debits', async () => {
    failOn('attempt_count = attempt_count + 1', 'ch-2', pgError('55P03'));
    const r = await cron();
    expect(debited()).toEqual(['sub-1', 'sub-3']);
    expect(r.status).toBe(500);
    expect(r.ran).toMatchObject({ errored: 1, submitted: 2, failures: [{ subscriptionId: 'sub-2', chargeId: 'ch-2', code: '55P03' }] });
  });

  it('a held row at the verify claim does not stop the other checks or the run', async () => {
    h.charges = [8, 9].map((n) => ({
      id: `ch-${n}`, company_id: `co-${n}`, subscription_id: `sub-${n}`, period_start: '2026-04-01', period_end: '2026-05-01',
      status: 'submitted', attempt_count: 1, last_attempt_at: 0, external_reference: `ref-${n}`,
    }));
    failOn('SET verifying_at = now()', 'ch-8', pgError('55P03'));
    const r = await cron();
    expect(h.verify.mock.calls).toEqual([['ref-9']]);
    expect(debited()).toEqual(['sub-1', 'sub-2', 'sub-3']);
    expect(r.status).toBe(500);
    expect(failureLines()).toEqual([expect.objectContaining({ subscriptionId: 'sub-8', stage: 'verify', code: '55P03' })]);
  });

  it('a clean run answers 200 and counts no failure', async () => {
    const r = await cron();
    expect(r.status).toBe(200);
    expect(r.generated).toMatchObject({ planned: 3, created: 3, failed: 0 });
    expect(r.ran).toMatchObject({ submitted: 3, errored: 0, unknown: 0 });
  });
});

describe('an error that is not one subscription\'s', () => {
  it.each([
    ['a lost connection', new Error('Connection terminated unexpectedly')],
    ['a connection failure code', pgError('08006')],
    ['an error in the query itself', pgError('42703')],
  ])('%s still stops the run with a 500', async (_what, error) => {
    failOn('INSERT INTO subscription_charges', 'sub-2', error);
    const r = await cron();
    expect(r.status).toBe(500);
    expect(r.generated).toBeUndefined();
    expect(h.charge).not.toHaveBeenCalled();
    expect(failureLines()).toEqual([]);
  });
});

describe('a debit whose answer is unknown is never sent again', () => {
  const lost = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });

  it('no answer from the provider: left submitted for the resolver, run not clean', async () => {
    h.charge.mockImplementation(async (i: { reference: string; amountCents: number; metadata: { subscription_charge_id: string } }) => {
      if (i.metadata.subscription_charge_id === 'ch-2') throw lost();
      return { status: 'success', reference: i.reference };
    });
    const r = await cron();
    expect(chargeOf(2).status).toBe('submitted');
    expect(r.status).toBe(500);
    expect(r.ran).toMatchObject({ unknown: 1, submitted: 2, failed: 0 });
    await cron();
    expect(debited()).toEqual(['sub-1', 'sub-2', 'sub-3']);
  });

  it.each([
    ['the provider refuses it', new PaystackRefusal('Paystack /transaction/charge_authorization: Invalid authorization')],
    ['it never left this machine', Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })],
  ])('when %s, no money moved: failed, retried later, run clean', async (_what, error) => {
    h.charge.mockRejectedValueOnce(error);
    const r = await cron();
    expect(chargeOf(1).status).toBe('failed');
    expect(r.status).toBe(200);
    expect(r.ran).toMatchObject({ failed: 1, unknown: 0, submitted: 2 });
  });

  it('the payment request cannot be recorded after a successful debit: the charge is settled, not failed', async () => {
    failOn('INSERT INTO paystack_payment_requests', 'ch-2', pgError('23503'));
    const r = await cron();
    expect(chargeOf(2).status).toBe('settled');
    expect(r.status).toBe(500);
    expect(r.ran).toMatchObject({ errored: 1 });
    await cron();
    expect(debited()).toEqual(['sub-1', 'sub-2', 'sub-3']);
  });

  it('the period cannot be advanced after a successful debit: the charge stays settled', async () => {
    failOn('UPDATE subscriptions s SET current_period_start', 'ch-2', pgError('55P03'));
    await cron();
    expect(chargeOf(2).status).toBe('settled');
    await cron();
    expect(debited()).toEqual(['sub-1', 'sub-2', 'sub-3']);
  });

  it('the connection is lost before the answer is recorded: 500, and the next run does not send it again', async () => {
    failOn('UPDATE subscription_charges SET status = ?, settled_at', 'ch-2', new Error('Connection terminated unexpectedly'));
    const first = await cron();
    expect(first.status).toBe(500);
    expect(chargeOf(2)).toMatchObject({ status: 'queued', attempt_count: 1 });
    h.fail = () => null;
    await cron();
    expect(debited().filter((id) => id === 'sub-2')).toHaveLength(1);
    expect(debited()).toContain('sub-3');
  });

  it('a retry that dies the same way is not sent a third time', async () => {
    h.charge.mockRejectedValueOnce(new PaystackRefusal('declined'));
    await cron(); // ch-1 refused: failed
    failOn('UPDATE subscription_charges SET status = ?, settled_at', 'ch-1', new Error('Connection terminated unexpectedly'));
    await cron(); // the retry is sent; its answer is not recorded
    h.fail = () => null;
    await cron();
    expect(debited().filter((id) => id === 'sub-1')).toHaveLength(2);
  });
});

/** A charge already sent with no answer, old enough for the resolver. */
const unanswered = (attempt_count: number) => ({
  id: 'ch-9', company_id: 'co-9', subscription_id: 'sub-9', period_start: '2026-04-01', period_end: '2026-05-01',
  status: 'submitted', attempt_count, last_attempt_at: 0, external_reference: 'ref-9',
});
const paystack = (status: number, code?: string) => new PaystackRefusal('Paystack /transaction/verify: no', status, code);
const sentReferences = () => h.charge.mock.calls
  .map((c) => (c[0] as { reference: string }).reference).filter((r) => r.startsWith('ref-9'));

describe('the resolver, on an unanswered debit', () => {
  it.each([400, 404])('a definite "not found" (%i + code) is a failure, retried under a fresh reference', async (status) => {
    h.subs = [];
    h.charges = [unanswered(1)];
    h.verify.mockRejectedValueOnce(paystack(status, 'transaction_not_found') as never);
    const r = await cron();
    expect(sentReferences()).toEqual(['ref-9_r2']);
    expect(chargeOf(9).status).toBe('settled');
    expect(r.status).toBe(200);
    expect(h.pastDue).toEqual([]);
  });

  it.each([
    ['401', paystack(401, 'invalid_Key')],
    ['429', paystack(429, 'rate_limited')],
    ['400 with no code', paystack(400)],
    ['404 with no code', paystack(404)],
    ['a 401 carrying the code', paystack(401, 'transaction_not_found')],
    ['a 5xx', new Error('Paystack /transaction/verify: HTTP 502')],
  ])('%s proves nothing: left submitted, not sent again', async (_what, error) => {
    h.subs = [];
    h.charges = [unanswered(1)];
    h.verify.mockRejectedValueOnce(error as never);
    const r = await cron();
    expect(chargeOf(9).status).toBe('submitted');
    expect(sentReferences()).toEqual([]);
    expect(r.status).toBe(500);
  });

  it.each([
    ['not found', () => h.verify.mockRejectedValueOnce(paystack(400, 'transaction_not_found') as never)],
    ['reported failed', () => h.verify.mockResolvedValueOnce({ status: 'failed' })],
  ])('the last attempt %s: the subscription goes past_due and nothing more is sent', async (_what, arrange) => {
    h.subs = [];
    h.charges = [unanswered(3)];
    arrange();
    await cron();
    expect(chargeOf(9).status).toBe('failed');
    expect(h.pastDue).toEqual(['ch-9']);
  });
});

describe('a retry after a confirmed failure', () => {
  it('goes out under a fresh reference; the first attempt keeps the charge\'s own', async () => {
    h.subs = h.subs.slice(0, 1);
    h.charge.mockRejectedValueOnce(new PaystackRefusal('declined', 400));
    await cron();
    await cron();
    const [first, second] = h.charge.mock.calls.map((c) => (c[0] as { reference: string }).reference);
    expect(second).toBe(`${first}_r2`);
  });
});
