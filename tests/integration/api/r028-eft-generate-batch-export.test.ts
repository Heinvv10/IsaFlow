/**
 * R-028 — the EFT export route reads columns that do not exist.
 *
 * `pages/api/accounting/eft-generate.ts` built each payment with
 * `amount: Number(p.amount || 0)` from `SELECT sp.*` — `supplier_payments` has
 * `total_amount`, not `amount` — so every payment carried 0,
 * `validateEFTBatch` answered "Amount must be greater than zero" and the route
 * 400'd. The header was wrong the same way: `company_name`,
 * `bank_account_number`, `bank_branch_code` and `payment_date` are not columns
 * of `supplier_payment_batches`, so the branch code and account number fell
 * back to '' and the action date to today.
 *
 * This test runs the real handler against a real database and asserts on the
 * bytes of the generated file: the amounts and account numbers in it are the
 * amounts and account numbers of the payments in the batch.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { sql } from '@/lib/neon';
import { handler } from '../../../pages/api/accounting/eft-generate';
import type { CompanyAuthedRequest } from '@/lib/auth';
import type { NextApiResponse } from 'next';

const DATABASE_URL = process.env.DATABASE_URL;
const HAS_DB = Boolean(DATABASE_URL) && !DATABASE_URL!.includes('dummy');
const describeIfDb = HAS_DB ? describe : describe.skip;

const COMPANY = randomUUID();
const OTHER_COMPANY = randomUUID();
const USER = randomUUID();
const TAG = `R028-${Date.now()}`;
// Batch numbers go into the 20-character batch-reference field.
const SUF = Date.now().toString(36).slice(-6);

let batchId: string;
let otherBatchId: string;
let bankAccountId: string;

interface Captured { statusCode: number; body: Record<string, unknown> }

function fakeRes(): NextApiResponse & Captured {
  const res = {
    statusCode: 0,
    body: {} as Record<string, unknown>,
    setHeader() { return res; },
    status(code: number) { res.statusCode = code; return res; },
    json(payload: Record<string, unknown>) { res.body = payload; return res; },
  };
  return res as unknown as NextApiResponse & Captured;
}

async function callHandler(companyId: string, body: Record<string, unknown>) {
  const res = fakeRes();
  const req = { method: 'POST', companyId, userId: USER, body } as unknown as CompanyAuthedRequest;
  await handler(req, res);
  return res;
}

async function makeCompany(id: string, name: string): Promise<void> {
  await sql`
    INSERT INTO companies (id, name, registration_number, created_at)
    VALUES (${id}::UUID, ${name}, ${TAG}, NOW())
    ON CONFLICT (id) DO NOTHING
  `;
}

async function makeSupplier(companyId: string, name: string, account: string, branch: string): Promise<string> {
  const rows = await sql`
    INSERT INTO suppliers (company_id, name, bank_account_number, bank_branch_code, bank_account_type, bank_name)
    VALUES (${companyId}::UUID, ${name}, ${account}, ${branch}, 'current', 'fnb')
    RETURNING id
  ` as Array<{ id: string }>;
  return rows[0]!.id;
}

async function makeBatch(companyId: string, bankAccount: string | null, number: string): Promise<string> {
  const rows = await sql`
    INSERT INTO supplier_payment_batches
      (company_id, batch_number, batch_date, total_amount, payment_count, payment_method, bank_account_id, status, created_by)
    VALUES
      (${companyId}::UUID, ${number}, DATE '2026-06-30', 0, 0, 'eft', ${bankAccount}::UUID, 'approved', ${USER}::UUID)
    RETURNING id
  ` as Array<{ id: string }>;
  return rows[0]!.id;
}

async function addPayment(companyId: string, batch: string, supplier: string, amount: number, reference: string): Promise<void> {
  await sql`
    INSERT INTO supplier_payments
      (company_id, supplier_id, payment_date, total_amount, payment_method, reference, status, batch_id, created_by)
    VALUES
      (${companyId}::UUID, ${supplier}::UUID, DATE '2026-06-30', ${amount}, 'eft', ${reference}, 'approved', ${batch}::UUID, ${USER}::UUID)
  `;
}

beforeAll(async () => {
  if (!HAS_DB) return;
  await makeCompany(COMPANY, `R028 Payer ${TAG}`);
  await makeCompany(OTHER_COMPANY, `R028 Other ${TAG}`);

  const account = await sql`
    INSERT INTO gl_accounts
      (company_id, account_code, account_name, account_type, normal_balance,
       bank_account_number, bank_branch_code, bank_account_type, bank_name)
    VALUES
      (${COMPANY}::UUID, 'R028BANK', 'R028 Cheque Account', 'asset', 'debit',
       '10203040506', '051001', 'current', 'standard_bank')
    RETURNING id
  ` as Array<{ id: string }>;
  bankAccountId = account[0]!.id;

  batchId = await makeBatch(COMPANY, bankAccountId, `R28-BATCH-${SUF}`);
  const one = await makeSupplier(COMPANY, 'R028 Supplier One', '9876543210', '632005');
  const two = await makeSupplier(COMPANY, 'R028 Supplier Two', '1111222233', '250655');
  await addPayment(COMPANY, batchId, one, 15000.5, 'R028-INV-1');
  await addPayment(COMPANY, batchId, two, 2499.99, 'R028-INV-2');

  otherBatchId = await makeBatch(OTHER_COMPANY, null, `R28-OTHER-${SUF}`);
});

afterAll(async () => {
  if (!HAS_DB) return;
  for (const company of [COMPANY, OTHER_COMPANY]) {
    await sql`DELETE FROM supplier_payments WHERE company_id = ${company}::UUID`;
    await sql`DELETE FROM supplier_payment_batches WHERE company_id = ${company}::UUID`;
    await sql`DELETE FROM suppliers WHERE company_id = ${company}::UUID`;
    await sql`DELETE FROM gl_accounts WHERE company_id = ${company}::UUID`;
    await sql`DELETE FROM companies WHERE id = ${company}::UUID`;
  }
});

describeIfDb('R-028: eft-generate exports an approved supplier payment batch', () => {
  it('writes the batch payments — amounts and account numbers — into the file', async () => {
    const res = await callHandler(COMPANY, { batchId, bank: 'standard_bank' });
    expect(res.statusCode).toBe(200);

    const data = (res.body as { data: { content: string; totalAmount: number; paymentCount: number; filename: string } }).data;
    expect(data.paymentCount).toBe(2);
    expect(data.totalAmount).toBe(17500.49);

    const lines = data.content.split('\n');
    const head = lines.find((l) => l.startsWith('H'))!;
    const txns = lines.filter((l) => l.startsWith('T'));
    const trailer = lines.find((l) => l.startsWith('Z'))!;

    // H + 6 branch + 11 account + 30 name + 6 date(YYMMDD)
    expect(head.slice(1, 7)).toBe('051001');
    expect(head.slice(7, 18)).toBe('10203040506');
    expect(head.slice(48, 54)).toBe('260630'); // batch_date, not today
    expect(data.filename).toContain('2026-06-30');

    // T + 6 branch + 11 account + 1 type + 11 amount(cents) + 30 name + 20 ref
    expect(txns).toHaveLength(2);
    const byAccount = new Map(txns.map((t) => [t.slice(7, 18), t]));
    expect(byAccount.get('09876543210')!.slice(1, 7)).toBe('632005');
    expect(byAccount.get('09876543210')!.slice(19, 30)).toBe('00001500050');
    expect(byAccount.get('01111222233')!.slice(1, 7)).toBe('250655');
    expect(byAccount.get('01111222233')!.slice(19, 30)).toBe('00000249999');

    // Z + 6 count + 12 total cents — the file's own total equals the payments
    expect(trailer.slice(1, 7)).toBe('000002');
    expect(trailer.slice(7, 19)).toBe('000001750049');
    const fileTotal = Number(trailer.slice(7, 19)) / 100;
    expect(fileTotal).toBe(data.totalAmount);
    const sum = txns.reduce((s, t) => s + Number(t.slice(19, 30)), 0) / 100;
    expect(sum).toBe(fileTotal);
  });

  it('does not export a batch belonging to another company', async () => {
    const res = await callHandler(COMPANY, { batchId: otherBatchId, bank: 'standard_bank' });
    expect(res.statusCode).toBe(404);
  });

  it('refuses the export when the batch names no bank account to pay from', async () => {
    const bare = await makeBatch(COMPANY, null, `R28-NOBNK-${SUF}`);
    const supplier = await makeSupplier(COMPANY, 'R028 Supplier Three', '5555666677', '198765');
    await addPayment(COMPANY, bare, supplier, 100, 'R028-INV-3');

    const res = await callHandler(COMPANY, { batchId: bare, bank: 'standard_bank' });
    expect(res.statusCode).toBe(400);
    const details = (res.body as { error: { details: string[] } }).error.details;
    expect(details.some((e) => e.startsWith('Batch account:'))).toBe(true);
  });

  it('refuses the export when a payment would overflow a fixed-width field (K-067)', async () => {
    const big = await makeBatch(COMPANY, bankAccountId, `R28-BIG-${SUF}`);
    const supplier = await makeSupplier(COMPANY, 'R028 Supplier Four', '4444555566', '198765');
    await addPayment(COMPANY, big, supplier, 1_000_000_000, 'R028-INV-4');

    const res = await callHandler(COMPANY, { batchId: big, bank: 'standard_bank' });
    expect(res.statusCode).toBe(400);
    const details = (res.body as { error: { details: string[] } }).error.details;
    expect(details).toContain('Payment 1: Amount exceeds 11 characters (12)');
  });

  it('enforces the narrower FNB reference width on the same batch that passes for Standard Bank', async () => {
    const wide = await makeBatch(COMPANY, bankAccountId, `R28-REF-${SUF}`);
    const supplier = await makeSupplier(COMPANY, 'R028 Supplier Five', '7777888899', '198765');
    await addPayment(COMPANY, wide, supplier, 250, 'R028-REFERENCE-TOO-L');

    expect((await callHandler(COMPANY, { batchId: wide, bank: 'standard_bank' })).statusCode).toBe(200);
    const res = await callHandler(COMPANY, { batchId: wide, bank: 'fnb' });
    expect(res.statusCode).toBe(400);
    const details = (res.body as { error: { details: string[] } }).error.details;
    expect(details).toContain('Payment 1: Reference exceeds 12 characters (20)');
  });
});
