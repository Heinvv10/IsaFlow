/**
 * Lines stored for a scanned bill, through the real upload, pipeline / capture post and approval routes: they add up to
 * the header net and VAT, and the header and journal are the document's own figures. Disposable DB only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { SignJWT } from 'jose';
import { assertDisposable, request, response } from './mfa-impersonation-postgres.helpers';
import { clearSystemAccountCache } from '@/modules/accounting/services/gl/systemAccountResolver';

const m = vi.hoisted(() => ({ n: 0, reply: {} as Record<string, unknown> }));
vi.mock('@/modules/accounting/services/capture/captureUploadForm', async (orig) => ({
  ...(await orig<typeof import('@/modules/accounting/services/capture/captureUploadForm')>()),
  parseUploadForm: async () => ({ files: { file: { originalFilename: 'bill.png', mimetype: 'image/png', size: 16 } } }),
  uploadedBuffer: () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`fixture-${m.n}`)]),
}));
vi.mock('@/lib/supabaseStorage', async (orig) => (await import('./capture-read-storage.helpers')).fakeSupabaseStorage(await orig()));

import capture from '../../pages/api/accounting/document-capture';
import pipeline from '../../pages/api/accounting/ai-invoice-pipeline';
import capturePost from '../../pages/api/accounting/capture/[id]/post';
import billAction from '../../pages/api/accounting/supplier-invoices-action';

assertDisposable();
const realFetch = globalThis.fetch;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const admin = crypto.randomUUID();
let token = '';

type Line = [string, number, 'standard' | 'zero_rated' | null];
const doc = (ref: string, vendor: string, lines: Line[], subtotal: number, vat: number, total: number, rate: number) => ({
  documentType: 'invoice', vendorName: vendor, vendorVatNumber: '4123456789', date: '2026-11-10', dueDate: null,
  referenceNumber: ref, currency: 'ZAR', subtotal, vatAmount: vat, vatRate: rate, totalAmount: total,
  lineItems: lines.map(([description, amount, cls]) => ({ description, quantity: 1, unitPrice: amount, total: amount, vatAmount: null, vatClassification: cls })),
});

async function call(handler: unknown, method: string, query: Record<string, string>, body?: unknown) {
  const req = request({ 'sb-access-token': token, active_company_id: company }, method) as never as Record<string, unknown>;
  req.url = '/api/accounting/probe'; req.query = query; req.body = body;
  const result = response();
  await (handler as (a: unknown, b: unknown) => Promise<void>)(req, result.res);
  return result.state as { statusCode: number; body: { data?: { document?: { id: string } } } & Record<string, unknown> };
}

let company = '';
let currentSupplier = '';
async function seedCompany(tag: string) {
  company = crypto.randomUUID();
  await pool.query("INSERT INTO companies(id,name,vat_number,vat_period,vat_system_type) VALUES($1,$2,'4000000000','monthly','invoice')", [company, `VAT probe ${tag}`]);
  await pool.query('INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,$3)', [company, admin, 'admin']);
  await pool.query(`INSERT INTO fiscal_periods(company_id,period_name,period_number,fiscal_year,start_date,end_date,status)
     VALUES($1,'FY',1,2026,'2026-01-01','2026-12-31','open')`, [company]);
  for (const [code, name, type, subtype, normal] of [
    ['6000', 'Expense', 'expense', 'default_expense', 'debit'], ['1300', 'VAT Input', 'asset', 'vat_input', 'debit'],
    ['2000', 'Payables', 'liability', 'payable', 'credit'], ['1000', 'Bank', 'asset', 'bank', 'debit']]) {
    await pool.query(`INSERT INTO gl_accounts(company_id,account_code,account_name,account_type,account_subtype,
       normal_balance,is_active,is_system_account) VALUES($1,$2,$3,$4,$5,$6,true,true)`, [company, code, name, type, subtype, normal]);
  }
  clearSystemAccountCache(company);
  const supplier = crypto.randomUUID();
  await pool.query('INSERT INTO suppliers(id,company_id,name,is_active) VALUES($1,$2,$3,true)', [supplier, company, `Vendor ${tag}`]);
  currentSupplier = supplier;
  return supplier;
}

async function scan(extracted: Record<string, unknown>): Promise<string> {
  m.n += 1; m.reply = extracted;
  const r = await call(capture, 'POST', {});
  if (r.statusCode !== 201) throw new Error(`capture ${r.statusCode} ${JSON.stringify(r.body)}`);
  const id = r.body.data!.document!.id;
  await vi.waitFor(async () => {
    const row = (await pool.query('SELECT read_state FROM captured_documents WHERE id=$1', [id])).rows[0];
    if (row.read_state !== 'done') throw new Error(row.read_state);
  }, { timeout: 20_000 });
  return id;
}


const gl = async () => (await pool.query(
  `SELECT a.account_code AS acc, SUM(jl.debit)::float8 AS dr, SUM(jl.credit)::float8 AS cr
     FROM gl_journal_lines jl JOIN gl_journal_entries je ON je.id = jl.journal_entry_id JOIN gl_accounts a ON a.id = jl.gl_account_id
    WHERE jl.company_id = $1 AND je.status = 'posted' GROUP BY 1 ORDER BY 1`, [company])).rows.map((r) => [r.acc, r.dr, r.cr]);

/** Posts a scanned bill through one of the two routes, with the supplier's rule set to publish by itself. Not approved here. */
async function posted(tag: string, lines: Line[], vat: number, total: number, via: 'pipeline' | 'capturePost', subtotal = total - vat) {
  const supplierId = await seedCompany(tag);
  await pool.query('INSERT INTO supplier_coding_rules (company_id, supplier_id, auto_publish, auto_publish_min_confidence) VALUES ($1, $2, true, 0)', [company, supplierId]);
  const documentId = await scan(doc(`INV-${tag}`, `Vendor ${tag}`, lines, subtotal, vat, total, 15));
  let answer;
  if (via === 'pipeline') answer = await call(pipeline, 'POST', {}, { documentId });
  else {
    const eventId = crypto.randomUUID();
    await pool.query(`INSERT INTO capture_events(id,company_id,channel,status,captured_document_id) VALUES($1,$2,'api','extracted',$3)`, [eventId, company, documentId]);
    answer = await call(capturePost, 'POST', { id: eventId }, {});
  }
  expect(answer.statusCode).toBeLessThan(300);
}

const bill = async () => (await pool.query(
  'SELECT id, status, tax_amount::float8 AS tax, total_amount::float8 AS total, notes FROM supplier_invoices WHERE company_id = $1', [company])).rows[0]!;
const lineRows = async () => (await pool.query(
  `SELECT i.description AS d, i.line_total::float8 AS line, i.tax_amount::float8 AS tax, i.vat_classification AS cls, i.tax_rate::float8 AS rate
     FROM supplier_invoice_items i JOIN supplier_invoices s ON s.id = i.supplier_invoice_id WHERE s.company_id = $1 ORDER BY i.line_total DESC`,
  [company])).rows;

async function billed(tag: string, lines: Line[], vat: number, total: number, via: 'pipeline' | 'capturePost' = 'pipeline') {
  await posted(tag, lines, vat, total, via);
  if ((await bill()).status !== 'approved') {
    expect((await call(billAction, 'POST', {}, { action: 'approve', invoiceId: (await bill()).id })).statusCode).toBe(200);
  }
  const items = (await lineRows()).map((x) => [x.d, x.line, x.tax, x.cls]);
  const header = await bill();
  return { header: [header.total, header.tax], notes: header.notes, items, gl: await gl() };
}

/** The journal of a bill: expense net, input VAT, payable total. As master posts it. */
const journal = (vat: number, total: number) => [['1300', vat, 0], ['2000', 0, total], ['6000', Math.round((total - vat) * 100) / 100, 0]];
beforeAll(async () => {
  process.env.VLLM_BASE_URL = 'http://vlm.probe.invalid/v1'; process.env.VLLM_API_KEY = 'probe'; process.env.VLM_MODEL = 'probe';
  vi.stubGlobal('fetch', async (url: unknown, init?: unknown) => {
    if (String(url).startsWith('http://vlm.probe.invalid')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(m.reply) } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return realFetch(url as string, init as RequestInit);
  });
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [admin, `${admin}@test.local`]);
  token = await new SignJWT({ sub: admin, aal: 'aal2' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h')
    .sign(new TextEncoder().encode(process.env.JWT_SECRET));
});
afterAll(async () => { vi.unstubAllGlobals(); await pool.end(); });


describe('a scanned supplier bill', () => {
  it.each(['pipeline', 'capturePost'] as const)('prices that include VAT are stored net (%s)', async (via) => {
    const b = await billed(`incl-${via}`, [['Widget', 1500, 'standard']], 195.65, 1500, via);
    expect(b.items).toEqual([['Widget', 1304.35, 195.65, 'standard']]);
    expect([b.header, b.gl, b.notes]).toEqual([[1500, 195.65], journal(195.65, 1500), null]);
  }, 120_000);

  it('a mixed bill with VAT-inclusive prices keeps each line\'s class', async () => {
    const b = await billed('mixed', [['Taxed', 1150, 'standard'], ['Zero', 500, 'zero_rated']], 150, 1650);
    expect(b.items).toEqual([['Taxed', 1000, 150, 'standard'], ['Zero', 500, 0, 'zero_rated']]);
    expect([b.header, b.gl, b.notes]).toEqual([[1650, 150], journal(150, 1650), null]);
  }, 120_000);

  it.each(['pipeline', 'capturePost'] as const)('a mixed bill the scan cannot split is one line with no class, and says so (%s)', async (via) => {
    const b = await billed(`unsplit-${via}`, [['Taxed', 1000, 'standard'], ['Other', 500, null]], 150, 1650, via);
    expect(b.items).toEqual([['As per invoice', 1500, 150, null]]);
    expect([b.header, b.gl]).toEqual([[1650, 150], journal(150, 1650)]);
    // What was read is kept on the bill, and the line carries the rate the header figures make, never 15.
    expect(String(b.notes).replace(/\u00a0/g, ' ')).toMatch(/^Check the VAT per line\.\nRead from the scan, does not add up to the bill total:\nTaxed: 1 x R\s?1\s?000[.,]00 = R\s?1\s?000[.,]00\nOther: 1 x R\s?500[.,]00 = R\s?500[.,]00$/);
    expect((await lineRows()).map((x) => x.rate)).toEqual([10]);
  }, 120_000);

  it('a VAT-inclusive bill matches its purchase order price for price, net with net', async () => {
    const b = await billed('po', [['Widget', 1150, 'standard']], 150, 1150);
    expect(b.items).toEqual([['Widget', 1000, 150, 'standard']]);
    const bill = (await pool.query('SELECT id, supplier_id FROM supplier_invoices WHERE company_id = $1', [company])).rows[0]!;
    const po = (await pool.query(`INSERT INTO purchase_orders (company_id, po_number, supplier_id, status) VALUES ($1, 'PO-1', $2, 'approved') RETURNING id`,
      [company, bill.supplier_id])).rows[0]!.id;
    const poItem = (await pool.query(`INSERT INTO po_items (purchase_order_id, description, quantity, unit_price, line_total)
      VALUES ($1, 'Widget', 1, 1000, 1000) RETURNING id`, [po])).rows[0]!.id;
    await pool.query('UPDATE supplier_invoice_items SET po_item_id = $2 WHERE supplier_invoice_id = $1', [bill.id, poItem]);
    const match = await call(billAction, 'POST', {}, { action: 'match', invoiceId: bill.id });
    expect(match.statusCode).toBe(200);
    const [line] = (match.body as unknown as { data: { itemResults: Array<{ priceVariancePct: number }> } }).data.itemResults;
    expect(line!.priceVariancePct).toBe(0);
  }, 120_000);
});

describe.each(['pipeline', 'capturePost'] as const)('a scanned bill that needs checking (%s)', (via) => {
  it('is published by itself only when it does not: the control', async () => {
    await posted(`auto-ok-${via}`, [['Widget', 1150, 'standard']], 150, 1150, via);
    expect((await bill()).status).toBe('approved');
  }, 120_000);

  it('stays a draft when its lines could not be made out, auto-publish and low value notwithstanding', async () => {
    await posted(`auto-unsplit-${via}`, [['Taxed', 1000, 'standard'], ['Other', 500, null]], 150, 1650, via);
    expect([(await bill()).status, await gl()]).toEqual(['draft', []]);
  }, 120_000);

  it('gets no line at all when its net and VAT do not make its total, and stays a draft that cannot be approved', async () => {
    await posted(`header-${via}`, [['Widget', 1150, 'standard']], 150, 1150, via, 900);
    const made = await bill();
    expect([made.status, made.total, made.tax, await lineRows(), await gl()]).toEqual(['draft', 1150, 150, [], []]);
    expect(String(made.notes)).toContain('do not add up to the total');
    expect(String(made.notes)).toContain('Read from the scan, does not add up to the bill total:');
    const approve = await call(billAction, 'POST', {}, { action: 'approve', invoiceId: made.id });
    expect([approve.statusCode >= 400, (await bill()).status, await gl()]).toEqual([true, 'draft', []]);
  }, 120_000);
});
