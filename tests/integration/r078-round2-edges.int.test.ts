/**
 * R-078 round 2 — two edges the blind review measured.
 *
 * 1. THE CLOCK. The WIP ageing's default date was UTC (toISOString) while the
 *    board, the job-cost report and the AR ageing read SAST (fmtDate). The
 *    billing exit is the invoice's own date, so between 00:00 and 02:00 SAST an
 *    invoice issued today was in the default-date WIP ageing (as at the UTC
 *    "yesterday") AND in the AR ageing (as at SAST today).
 *
 * 2. THE DECISION on a legacy `invoiced` entry with no approved_at: NOT WIP at
 *    any date, even on a draft. time-entries-invoice.ts invoices draft and
 *    submitted time too, so the column is no evidence of approval, and WIP is
 *    approved work only (wipAsOf, UNDATED APPROVAL). The practice twin — a
 *    `billed` entry with no approved_at — IS WIP (r078-wip-until-issued,
 *    shape `undated`), because only approved time can be billed.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { sql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { getWipAging, getRevenuePipeline } from '@/modules/accounting/services/practice/practiceReportsService';
import { getWipByClient } from '@/modules/accounting/services/practice/practiceWipService';
import { getARAging } from '@/modules/accounting/services/ar/arAgingService';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

const CLOCK = randomUUID();
const LEGACY = randomUUID();
const USER = randomUUID();
const TAG = `R078R2-${Date.now()}`;
const TODAY = fmtDate(new Date());
const shift = (days: number) => { const d = new Date(); d.setDate(d.getDate() + days); return fmtDate(d); };

async function seed(company: string, o: { invoiceStatus: string; invoiceDate: string; entryStatus: string;
  approvedAt: string | null; amount: number }): Promise<void> {
  await sql`INSERT INTO companies (id, name, registration_number) VALUES (${company}::UUID, ${`${TAG} ${company}`}, ${company})`;
  const [pc] = (await sql`INSERT INTO practice_clients (company_id, legal_name) VALUES (${company}::UUID, ${TAG})
    RETURNING id`) as { id: string }[];
  const [cust] = (await sql`INSERT INTO customers (company_id, name) VALUES (${company}::UUID, ${TAG})
    RETURNING id`) as { id: string }[];
  const [inv] = (await sql`
    INSERT INTO customer_invoices (company_id, client_id, customer_id, invoice_number, invoice_date, due_date, status,
      subtotal, tax_rate, tax_amount, total_amount, amount_paid, created_by)
    VALUES (${company}::UUID, ${cust!.id}::UUID, ${cust!.id}::UUID, ${TAG}, ${o.invoiceDate}::date, ${o.invoiceDate}::date,
      ${o.invoiceStatus}, ${o.amount}, 0, 0, ${o.amount}, 0, ${USER}::UUID)
    RETURNING id`) as { id: string }[];
  await sql`
    INSERT INTO time_entries (company_id, user_id, task_description, entry_date, hours, line_total, billable, status,
      practice_client_id, approved_at, billed_at, invoice_id, invoiced)
    VALUES (${company}::UUID, ${USER}::UUID, ${TAG}, ${shift(-60)}::date, 1, ${o.amount}, true, ${o.entryStatus},
      ${pc!.id}::UUID, ${o.approvedAt}::timestamptz,
      ${o.entryStatus === 'billed' ? `${o.invoiceDate}T12:00:00+02:00` : null}::timestamptz,
      ${inv!.id}::UUID, ${o.entryStatus === 'invoiced'})`;
}

const wipTotal = async (company: string, asOfDate?: string) =>
  (await getWipAging(company, asOfDate ? { asOfDate } : {})).reduce((s, r) => s + r.total, 0);
const arTotal = async (company: string) =>
  (await getARAging(company)).reduce((s, b) => s + b.current + b.days30 + b.days60 + b.days90 + b.days120Plus, 0);

describeIfDb('R-078 round 2', () => {
  beforeAll(async () => {
    assertDisposable();
    await sql`INSERT INTO users (id, email, role, is_active) VALUES (${USER}, ${USER + '@test.local'}, 'admin', true)`;
    await seed(CLOCK, { invoiceStatus: 'approved', invoiceDate: TODAY, entryStatus: 'billed',
      approvedAt: `${shift(-50)}T12:00:00+02:00`, amount: 700 });
    await seed(LEGACY, { invoiceStatus: 'draft', invoiceDate: shift(-30), entryStatus: 'invoiced',
      approvedAt: null, amount: 90 });
  }, 60000);

  afterEach(() => { vi.useRealTimers(); });

  afterAll(async () => {
    for (const c of [CLOCK, LEGACY]) {
      await sql`DELETE FROM time_entries WHERE company_id = ${c}::UUID`;
      await sql`DELETE FROM customer_invoices WHERE company_id = ${c}::UUID`;
      await sql`DELETE FROM customers WHERE company_id = ${c}::UUID`;
      await sql`DELETE FROM practice_clients WHERE company_id = ${c}::UUID`;
      await sql`DELETE FROM companies WHERE id = ${c}::UUID`;
    }
    await sql`DELETE FROM users WHERE id = ${USER}`;
  }, 60000);

  it('at 00:30 SAST an invoice issued today is in AR only — the default-date WIP ageing agrees with the board', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${TODAY}T00:30:00+02:00`));
    const board = (await getWipByClient(CLOCK)).reduce((s, c) => s + c.totalValue, 0);
    expect({ aging: await wipTotal(CLOCK), pipeline: (await getRevenuePipeline(CLOCK, {})).totalApproved, board,
      ar: await arTotal(CLOCK) }).toEqual({ aging: 0, pipeline: 0, board: 0, ar: 700 });
  });

  it('a legacy invoiced entry with no approved_at is not WIP at any date, even on a draft (decision)', async () => {
    for (const d of [shift(-45), shift(-30), shift(-10), TODAY]) {
      expect({ d, wip: await wipTotal(LEGACY, d) }).toEqual({ d, wip: 0 });
    }
  });
});
