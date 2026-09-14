/**
 * R-078 — billed time was in neither WIP nor debtors.
 *
 * Both invoicing paths create the invoice as a DRAFT and mark the entry billed
 * at once, so the entry left WIP on the spot while the ageing (which excludes
 * drafts) did not admit the invoice until it was approved. For as long as the
 * invoice stayed draft the work was in no report of what the practice is owed.
 *
 * The rule now (lead's decision, 2026-09-14): an entry stays in WIP until the
 * invoice it is billed to is ISSUED — in the AR ageing's population on that
 * date. That is checked here BY OUTCOME against the real ageing service: for
 * every shape and every date, the entry's value is in WIP or in the ageing,
 * exactly once, never both and never neither.
 *
 * One practice client and one customer per shape, so each shape reads alone.
 * Every entry was approved on APP.
 *
 *   draft        billed to a draft invoice dated IVD            WIP from APP, always
 *   issued       billed to an approved invoice dated IVD        WIP [APP, IVD), AR from IVD
 *   pending      billed to a pending_approval invoice           WIP always
 *   cancelled    billed to a cancelled invoice                  WIP always
 *   legacy       legacy path ('invoiced') to a draft invoice    WIP always
 *   future       billed to an approved invoice dated FUT        WIP at every date up to today
 *   delDraft     billed to a soft-deleted draft                 WIP always
 *   delIssued    approved at IVD, deleted, reversal dated REV   WIP [APP, IVD), AR [IVD, REV), WIP from REV
 *   undated      billed to a draft, approved_at NULL (approved   WIP from its work date APP, always
 *                by the pre-2026-09-10 approveEntries path)
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { sql } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { getWipAging, getRevenuePipeline } from '@/modules/accounting/services/practice/practiceReportsService';
import { getWipByClient } from '@/modules/accounting/services/practice/practiceWipService';
import { getJobCostReport } from '@/modules/accounting/services/practice/jobCostService';
import { getARAging } from '@/modules/accounting/services/ar/arAgingService';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;

const COMPANY = randomUUID();
const USER = randomUUID();
const TAG = `R078-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

function shift(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return fmtDate(d);
}
const TODAY = fmtDate(new Date());
const APP = shift(-100);
const IVD = shift(-45);
const REV = shift(-20);
const FUT = shift(10);
const at = (d: string) => `${d}T12:00:00+02:00`;

interface Shape {
  key: string; amount: number; invoiceStatus: string; invoiceDate: string;
  entryStatus?: 'billed' | 'invoiced'; deleted?: boolean; reversedOn?: string; undatedApproval?: boolean;
  /** Is the entry in WIP as at `d`? (It is in the ageing exactly when it is not.) */
  wip: (d: string) => boolean;
}

const SHAPES: Shape[] = [
  { key: 'draft', amount: 500, invoiceStatus: 'draft', invoiceDate: IVD, wip: () => true },
  { key: 'issued', amount: 300, invoiceStatus: 'approved', invoiceDate: IVD, wip: (d) => d < IVD },
  { key: 'pending', amount: 70, invoiceStatus: 'pending_approval', invoiceDate: IVD, wip: () => true },
  { key: 'cancelled', amount: 90, invoiceStatus: 'cancelled', invoiceDate: IVD, wip: () => true },
  { key: 'legacy', amount: 20, invoiceStatus: 'draft', invoiceDate: IVD, entryStatus: 'invoiced', wip: () => true },
  { key: 'future', amount: 40, invoiceStatus: 'approved', invoiceDate: FUT, wip: () => true },
  { key: 'delDraft', amount: 11, invoiceStatus: 'draft', invoiceDate: IVD, deleted: true, wip: () => true },
  { key: 'delIssued', amount: 7, invoiceStatus: 'approved', invoiceDate: IVD, deleted: true, reversedOn: REV,
    wip: (d) => d < IVD || d >= REV },
  { key: 'undated', amount: 3, invoiceStatus: 'draft', invoiceDate: IVD, undatedApproval: true, wip: () => true },
];

const clientOf = new Map<string, string>();
const customerOf = new Map<string, string>();

async function seed(s: Shape): Promise<void> {
  const [pc] = (await sql`INSERT INTO practice_clients (company_id, legal_name)
    VALUES (${COMPANY}::UUID, ${`${TAG} ${s.key}`}) RETURNING id`) as { id: string }[];
  const [cust] = (await sql`INSERT INTO customers (company_id, name)
    VALUES (${COMPANY}::UUID, ${`${TAG} ${s.key}`}) RETURNING id`) as { id: string }[];
  clientOf.set(s.key, pc!.id);
  customerOf.set(s.key, cust!.id);
  let journal: string | null = null;
  if (s.reversedOn) {
    journal = randomUUID();
    await sql`INSERT INTO gl_journal_entries (id, company_id, entry_number, entry_date, description, status, source, created_by)
      VALUES (${journal}::UUID, ${COMPANY}::UUID, ${`JE-${TAG}-o`}, ${s.invoiceDate}::date, 'approval', 'posted', 'manual', ${USER}::UUID)`;
    await sql`INSERT INTO gl_journal_entries (company_id, entry_number, entry_date, description, status, source,
        reversal_of_id, created_by)
      VALUES (${COMPANY}::UUID, ${`JE-${TAG}-r`}, ${s.reversedOn}::date, 'delete reversal', 'posted', 'manual',
        ${journal}::UUID, ${USER}::UUID)`;
  }
  const [inv] = (await sql`
    INSERT INTO customer_invoices (company_id, client_id, customer_id, invoice_number, invoice_date, due_date,
      status, subtotal, tax_rate, tax_amount, total_amount, amount_paid, created_by, gl_journal_entry_id, deleted_at)
    VALUES (${COMPANY}::UUID, ${cust!.id}::UUID, ${cust!.id}::UUID, ${`${TAG}-${s.key}`}, ${s.invoiceDate}::date,
      ${s.invoiceDate}::date, ${s.invoiceStatus}, ${s.amount}, 0, 0, ${s.amount}, 0, ${USER}::UUID, ${journal}::UUID,
      ${s.deleted ? at(TODAY) : null}::timestamptz)
    RETURNING id`) as { id: string }[];
  const status = s.entryStatus ?? 'billed';
  await sql`
    INSERT INTO time_entries (company_id, user_id, task_description, entry_date, hours, line_total, billable,
      status, practice_client_id, approved_at, billed_at, invoice_id, invoiced)
    VALUES (${COMPANY}::UUID, ${USER}::UUID, ${TAG}, ${APP}::date, 1, ${s.amount}, true, ${status}, ${pc!.id}::UUID,
      ${s.undatedApproval ? null : at(APP)}::timestamptz, ${status === 'billed' ? at(s.invoiceDate > TODAY ? TODAY : s.invoiceDate) : null}::timestamptz,
      ${inv!.id}::UUID, ${status === 'invoiced'})`;
}

async function wipByShape(d: string): Promise<Map<string, number>> {
  const rows = await getWipAging(COMPANY, { asOfDate: d });
  const out = new Map<string, number>();
  for (const s of SHAPES) out.set(s.key, rows.find((r) => r.practiceClientId === clientOf.get(s.key))?.total ?? 0);
  return out;
}

async function arByShape(d: string): Promise<Map<string, number>> {
  const buckets = await getARAging(COMPANY, d);
  const out = new Map<string, number>();
  for (const s of SHAPES) {
    const b = buckets.find((x) => x.entityId === customerOf.get(s.key));
    out.set(s.key, b ? b.current + b.days30 + b.days60 + b.days90 + b.days120Plus : 0);
  }
  return out;
}

describeIfDb('R-078 an entry stays in WIP until the invoice it is billed to is issued', () => {
  beforeAll(async () => {
    assertDisposable();
    await sql`INSERT INTO companies (id, name, registration_number) VALUES (${COMPANY}::UUID, ${'R078 ' + TAG}, ${TAG})`;
    await sql`INSERT INTO users (id, email, role, is_active) VALUES (${USER}, ${USER + '@test.local'}, 'admin', true)`;
    for (const s of SHAPES) await seed(s);
  }, 60000);

  afterAll(async () => {
    await sql`DELETE FROM time_entries WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customer_invoices WHERE company_id = ${COMPANY}::UUID`;
    await sql`UPDATE gl_journal_entries SET reversal_of_id = NULL WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_journal_entries WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM customers WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM practice_clients WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM companies WHERE id = ${COMPANY}::UUID`;
    await sql`DELETE FROM users WHERE id = ${USER}`;
  }, 60000);

  const DATES: [string, () => string][] = [
    ['the approval day', () => APP], ['between approval and invoice', () => shift(-70)],
    ['the invoice day', () => IVD], ['between invoice and reversal', () => shift(-30)],
    ['the reversal day', () => REV], ['after the reversal', () => shift(-10)], ['today', () => TODAY],
  ];

  for (const [label, dateOf] of DATES) {
    it(`${label}: every shape is in WIP or in the ageing, exactly once`, async () => {
      const d = dateOf();
      const [wip, ar] = await Promise.all([wipByShape(d), arByShape(d)]);
      for (const s of SHAPES) {
        const where = { shape: s.key, asOf: d };
        expect({ ...where, wip: wip.get(s.key) }).toEqual({ ...where, wip: s.wip(d) ? s.amount : 0 });
        expect({ ...where, total: (wip.get(s.key) ?? 0) + (ar.get(s.key) ?? 0) }).toEqual({ ...where, total: s.amount });
      }
    });
  }

  it('before approval the work is in neither — it was not yet WIP', async () => {
    const wip = await wipByShape(shift(-120));
    expect([...wip.values()].reduce((a, b) => a + b, 0)).toBe(0);
  });

  it('every WIP consumer reports the same figure today', async () => {
    const expected = SHAPES.filter((s) => s.wip(TODAY)).reduce((a, s) => a + s.amount, 0);
    const aging = (await getWipAging(COMPANY, { asOfDate: TODAY })).reduce((a, r) => a + r.total, 0);
    const pipeline = await getRevenuePipeline(COMPANY, { asOfDate: TODAY });
    const board = (await getWipByClient(COMPANY)).reduce((a, c) => a + c.totalValue, 0);
    const jobCost = await getJobCostReport(COMPANY, { groupBy: 'client' });
    expect({ aging, pipeline: pipeline.totalApproved, board, jobCostUnbilled: jobCost.totals.unbilledValue })
      .toEqual({ aging: expected, pipeline: expected, board: expected, jobCostUnbilled: expected });
    // Nothing was issued in the trailing 30 days: `issued` and `delIssued` were
    // issued 45 days ago, and `delIssued` has since left the ageing again.
    expect(pipeline.totalInvoicedLast30d).toBe(0);
  });

  it('the revenue pipeline counts an issue inside the trailing window as invoiced, and nothing twice', async () => {
    const p = await getRevenuePipeline(COMPANY, { asOfDate: shift(-30) });
    // Only `issued` (300) and `delIssued` (7) reached the ageing, both on IVD, 15 days before.
    expect(p.totalInvoicedLast30d).toBe(307);
    expect(p.totalApproved).toBe(SHAPES.filter((s) => s.wip(shift(-30))).reduce((a, s) => a + s.amount, 0));
  });
});
