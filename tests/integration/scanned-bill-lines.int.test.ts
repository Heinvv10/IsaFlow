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
// The suite uploads more than one address may read in a quarter of an hour; the limiter is not what it tests.
vi.mock('@/lib/rateLimit', async (orig) => ({ ...(await orig<typeof import('@/lib/rateLimit')>()), checkAiRateLimit: async () => true }));
vi.mock('@/lib/supabaseStorage', async (orig) => (await import('./capture-read-storage.helpers')).fakeSupabaseStorage(await orig()));

import capture from '../../pages/api/accounting/document-capture';
import pipeline from '../../pages/api/accounting/ai-invoice-pipeline';
import capturePost from '../../pages/api/accounting/capture/[id]/post';
import billAction from '../../pages/api/accounting/supplier-invoices-action';
import billDetail from '../../pages/api/accounting/supplier-invoices-detail';
import { generateSupplierInvoicePdf } from '@/modules/accounting/services/ap/supplierInvoicePdfBuilder';
import { fmtZAR } from '@/modules/accounting/services/core/pdfShared';
import { getBankLineInvoices } from '@/modules/accounting/services/bank/bankLineInvoiceService';
import { getSupplierInvoiceTool, listSupplierInvoicesTool } from '@/lib/mcp/tools/supplierInvoices';
import { callTool } from './helpers/poImportHarness';
import { updateSupplierInvoiceTool } from '@/lib/mcp/tools/writeUpdateSupplierInvoice';
import { approveSupplierInvoiceTool } from '@/lib/mcp/tools/writeSupplierInvoices';
import { bulkApproveSupplierInvoicesTool } from '@/lib/mcp/tools/writeBulkApproveSupplierInvoices';
import billBulkAction from '../../pages/api/accounting/supplier-invoices-bulk-action';
import { generateVAT201 } from '@/modules/accounting/services/reports/vat201Service';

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
    expect(String(b.notes).replace(/\u00a0/g, ' ')).toMatch(/^Amounts add up, but the VAT per line could not be read\. Check the VAT per line\.\nRead from the scan:\nTaxed: 1 x R\s?1\s?000[.,]00 = R\s?1\s?000[.,]00\nOther: 1 x R\s?500[.,]00 = R\s?500[.,]00$/);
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
    expect((await pool.query('SELECT subtotal::float8 AS net FROM supplier_invoices WHERE company_id = $1', [company])).rows).toEqual([{ net: 900 }]);
    expect(String(made.notes)).toContain('do not add up to the total');
    expect(String(made.notes)).toContain('Read from the scan, does not add up to the bill total:');
    // Every way of approving says which three figures disagree: the bill keeps the net the document shows.
    const figures = /net R 900[.,]00 plus VAT R 150[.,]00 is R 1 050[.,]00, but its total is R 1 150[.,]00/;
    const plain = (value: unknown) => JSON.stringify(value).replace(/\\u00a0|\u00a0/g, ' ');
    const page = await call(billAction, 'POST', {}, { action: 'approve', invoiceId: made.id });
    expect([page.statusCode, plain(page.body)]).toEqual([400, expect.stringMatching(figures)]);
    const several = await call(billBulkAction, 'POST', {}, { action: 'approve', invoiceIds: [made.id] });
    expect(plain(several.body)).toMatch(figures);
    const ctx = { co: company, owner: admin } as never;
    const one = await callTool(pool, ctx, approveSupplierInvoiceTool, { invoice_id: made.id });
    expect([one.isError, plain(one.text)]).toEqual([true, expect.stringMatching(figures)]);
    for (const dry_run of [true, false]) {
      expect(plain((await callTool(pool, ctx, bulkApproveSupplierInvoicesTool, { invoice_ids: [made.id], dry_run })).text)).toMatch(figures);
    }
    expect([(await bill()).status, await gl()]).toEqual(['draft', []]);
  }, 120_000);

  it('is not approved by a connected assistant when its lines could not be made out; a person can', async () => {
    await posted('AGENT', [['Cable', 300, 'standard']], 300, 2300, 'pipeline', 2000);
    const made = await bill();
    const ctx = { co: company, owner: admin } as never;
    const one = await callTool(pool, ctx, approveSupplierInvoiceTool, { invoice_id: made.id });
    expect([one.isError, one.text]).toEqual([true, expect.stringContaining('need checking by a person')]);
    for (const dry_run of [true, false]) {
      expect((await callTool(pool, ctx, bulkApproveSupplierInvoicesTool, { invoice_ids: [made.id], dry_run })).text)
        .toContain('need checking by a person');
    }
    expect([(await bill()).status, await gl()]).toEqual(['draft', []]);
    expect((await call(billAction, 'POST', {}, { action: 'approve', invoiceId: made.id })).statusCode).toBe(200);
  }, 120_000);

  it('whose lines an assistant has put right is still for a person, and both MCP reads say so', async () => {
    await posted(`fixed-${via}`, [['Widget', 1150, 'standard']], 150, 1150, via, 900);
    const made = await bill();
    const ctx = { co: company, owner: admin } as never;
    const waiting = async () => {
      const one = JSON.parse((await callTool(pool, ctx, getSupplierInvoiceTool, { invoice_id: made.id })).text) as { approval_needs_a_person?: string | null };
      const list = JSON.parse((await callTool(pool, ctx, listSupplierInvoicesTool, {})).text) as { invoices: Array<{ approval_needs_a_person?: string | null }> };
      expect(list.invoices.map((i) => i.approval_needs_a_person)).toEqual([one.approval_needs_a_person]);
      return one.approval_needs_a_person;
    };
    expect(await waiting()).toMatch(/plus VAT/);

    const fixed = await callTool(pool, ctx, updateSupplierInvoiceTool, {
      invoice_id: made.id, idempotency_key: `fix-${made.id}`, change_total: true,
      lines: [{ description: 'Widget', quantity: 1, unit_price: 1000, tax_rate: 15 }],
    });
    expect([fixed.isError, fixed.isError ? fixed.text : '']).toEqual([false, '']);
    expect([(await bill()).total, (await bill()).tax]).toEqual([1150, 150]);

    expect(await waiting()).toContain('need checking by a person');
    const one = await callTool(pool, ctx, approveSupplierInvoiceTool, { invoice_id: made.id });
    expect([one.isError, one.text]).toEqual([true, expect.stringContaining('need checking by a person')]);
    for (const dry_run of [true, false]) {
      expect((await callTool(pool, ctx, bulkApproveSupplierInvoicesTool, { invoice_ids: [made.id], dry_run })).text).toContain('need checking by a person');
    }
    expect([(await bill()).status, await gl()]).toEqual(['draft', []]);
    expect((await call(billAction, 'POST', {}, { action: 'approve', invoiceId: made.id })).statusCode).toBe(200);
    expect(await gl()).toEqual(journal(150, 1150));
    expect(await waiting()).toBeNull();
  }, 120_000);

  it('can be approved when its header adds up, although its line does not come to the header net', async () => {
    await posted(`differs-${via}`, [['Widget', 1150, 'standard'], ['Other', 1, null]], 150, 1150, via);
    const made = await bill();
    await pool.query('UPDATE supplier_invoice_items SET line_total = 900, unit_price = 900 WHERE supplier_invoice_id = $1', [made.id]);
    expect((await call(billAction, 'POST', {}, { action: 'approve', invoiceId: made.id })).statusCode).toBe(200);
    expect(await gl()).toEqual(journal(150, 1150));
  }, 120_000);
});

/** A posted payment of the bill, matched by a bank line: what the bank line's "paid bill lines" list reads. */
async function paidByBankLine(billId: string, supplierId: string, total: number): Promise<string> {
  const account = async (code: string) => (await pool.query('SELECT id FROM gl_accounts WHERE company_id = $1 AND account_code = $2', [company, code])).rows[0]!.id;
  const [je, leg, payment, line] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await pool.query(`INSERT INTO gl_journal_entries (id, company_id, entry_number, entry_date, description, status, created_by)
    VALUES ($1, $2, 'PAY-1', '2026-11-20', 'Payment', 'draft', $3)`, [je, company, admin]);
  await pool.query(`INSERT INTO gl_journal_lines (id, company_id, journal_entry_id, gl_account_id, debit, credit)
    VALUES ($1, $2, $3, $4, 0, $5), (gen_random_uuid(), $2, $3, $6, $5, 0)`, [leg, company, je, await account('1000'), total, await account('2000')]);
  await pool.query("UPDATE gl_journal_entries SET status = 'posted' WHERE id = $1", [je]);
  await pool.query(`INSERT INTO supplier_payments (id, company_id, payment_number, supplier_id, payment_date, total_amount, status, gl_journal_entry_id, created_by)
    VALUES ($1, $2, 'SP-1', $3, '2026-11-20', $4, 'processed', $5, $6)`, [payment, company, supplierId, total, je, admin]);
  await pool.query('INSERT INTO payment_allocations (payment_id, invoice_id, amount_allocated) VALUES ($1, $2, $3)', [payment, billId, total]);
  await pool.query(`INSERT INTO bank_transactions (id, company_id, bank_account_id, transaction_date, amount, description, status, matched_journal_line_id)
    VALUES ($1, $2, $3, '2026-11-20', $4, 'EFT', 'matched', $5)`, [line, company, await account('1000'), -total, leg]);
  return line;
}

describe.each([
  ['a bill printed with VAT included', [['Taxed', 1150, 'standard']] as Line[], 1150, [[1000, 150]]],
  ['a mixed bill', [['Taxed', 1150, 'standard'], ['Zero', 500, 'zero_rated']] as Line[], 1650, [[1000, 150], [500, 0]]],
])('every place that shows a line figure, for %s', (_what, lines, total, figures) => {
  it('shows the line net and its VAT: bill page, PDF, MCP, the bank line that paid it, and PO matching', async () => {
    await billed(`readers-${lines.length}`, lines, 150, total);
    const made = (await pool.query('SELECT id, supplier_id FROM supplier_invoices WHERE company_id = $1', [company])).rows[0]!;
    const pairs = (items: Array<{ lineTotal: number; taxAmount: number }>) => items.map((i) => [i.lineTotal, i.taxAmount]).sort((a, b) => b[0]! - a[0]!);

    const page = await call(billDetail, 'GET', { id: made.id });
    expect(pairs((page.body.data as unknown as { items: Array<{ lineTotal: number; taxAmount: number }> }).items)).toEqual(figures);

    const pdf = (await generateSupplierInvoicePdf(company, made.id)).toString('latin1');
    for (const [net, vat] of figures) {
      expect(pdf).toContain(`(${fmtZAR(net!)})`);
      expect(pdf).toContain(`(${fmtZAR(vat!)})`);
    }

    const out = await getSupplierInvoiceTool.handler({ invoice_id: made.id },
      { companyId: company, userId: admin, scopes: ['read:accounting'], companyRole: 'admin', tokenJti: null, oauthAppId: null } as never) as { content: Array<{ text: string }> };
    const items = (JSON.parse(out.content[0]!.text) as { items: Array<Record<string, number>> }).items;
    expect(items.map((i) => [i.line_total, i.tax_amount]).sort((a, b) => b[0]! - a[0]!)).toEqual(figures);

    const bankLine = await paidByBankLine(made.id, made.supplier_id, total);
    const paid = await getBankLineInvoices(company, bankLine);
    expect(paid!.invoices[0]!.lines.map((l) => l.amount).sort((a, b) => b - a)).toEqual(figures.map((f) => f[0]));

    const po = (await pool.query(`INSERT INTO purchase_orders (company_id, po_number, supplier_id, status) VALUES ($1, 'PO-1', $2, 'approved') RETURNING id`,
      [company, made.supplier_id])).rows[0]!.id;
    for (const [i, [net]] of figures.entries()) {
      const poItem = (await pool.query(`INSERT INTO po_items (purchase_order_id, description, quantity, unit_price, line_total)
        VALUES ($1, $2, 1, $3, $3) RETURNING id`, [po, `PO line ${i}`, net])).rows[0]!.id;
      await pool.query('UPDATE supplier_invoice_items SET po_item_id = $2 WHERE supplier_invoice_id = $1 AND line_total = $3', [made.id, poItem, net]);
    }
    const match = await call(billAction, 'POST', {}, { action: 'match', invoiceId: made.id });
    const variances = (match.body as unknown as { data: { itemResults: Array<{ priceVariancePct: number }> } }).data.itemResults.map((l) => l.priceVariancePct);
    expect(variances).toEqual(figures.map(() => 0));
  }, 120_000);
});

/**
 * Posts a mixed VAT-inclusive bill as a person who may not approve bills (so it waits as a draft), puts each line on its own
 * project and cost centre, approves it, and reads what the journal put on each.
 */
describe('the project and cost centre split of a mixed VAT-inclusive bill', () => {
  it('follows each line net of VAT, and the total is unchanged to the cent', async () => {
    await seedCompany('split');
    const documentId = await scan(doc('INV-split', 'Vendor split', [['Taxed', 1150, 'standard'], ['Zero', 500, 'zero_rated']], 1500, 150, 1650, 15));
    const clerk = crypto.randomUUID();
    await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'viewer',true)", [clerk, `${clerk}@test.local`]);
    await pool.query("INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,'manager')", [company, clerk]);
    await pool.query("INSERT INTO permission_modules (module_key, module_name, display_order) VALUES ('suppliers', 'Suppliers & AP', 30) ON CONFLICT (module_key) DO NOTHING");
    await pool.query("INSERT INTO company_user_permissions (company_id, user_id, module_key, can_read, can_write, can_approve) VALUES ($1, $2, 'suppliers', true, true, false)", [company, clerk]);
    const own = token;
    token = await new SignJWT({ sub: clerk, aal: 'aal2' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h')
      .sign(new TextEncoder().encode(process.env.JWT_SECRET));
    try {
      expect((await call(pipeline, 'POST', {}, { documentId })).statusCode).toBeLessThan(300);
    } finally { token = own; }
    const made = await bill();
    expect(made.status).toBe('draft');
    const names = new Map<string, string>();
    for (const [name, net] of [['A', 'largest'], ['B', 'smallest']] as const) {
      const project = (await pool.query("INSERT INTO projects (company_id, project_number, name) VALUES ($1, $2, $2) RETURNING id", [company, name])).rows[0]!.id;
      const centre = (await pool.query("INSERT INTO cost_centres (company_id, code, name) VALUES ($1, $2, $2) RETURNING id", [company, name])).rows[0]!.id;
      names.set(project, name); names.set(centre, name);
      await pool.query(`UPDATE supplier_invoice_items SET project_id = $2, cc1_id = $3 WHERE id = (SELECT id FROM supplier_invoice_items
        WHERE supplier_invoice_id = $1 ORDER BY line_total ${net === 'largest' ? 'DESC' : 'ASC'} LIMIT 1)`, [made.id, project, centre]);
    }
    expect((await call(billAction, 'POST', {}, { action: 'approve', invoiceId: made.id })).statusCode).toBe(200);
    const split = (await pool.query(
      `SELECT jl.project_id, jl.cc1_id, SUM(jl.debit)::float8 AS dr FROM gl_journal_lines jl JOIN gl_accounts a ON a.id = jl.gl_account_id
        WHERE jl.company_id = $1 AND a.account_code = '6000' GROUP BY 1, 2`, [company])).rows
      .map((x) => [names.get(x.project_id), names.get(x.cc1_id), x.dr]).sort();
    expect(split).toEqual([['A', 'A', 1000], ['B', 'B', 500]]);
    expect(await gl()).toEqual(journal(150, 1650));
  }, 120_000);
});

describe('the one line of an unsplit bill keeps the bill\'s VAT to the cent', () => {
  it('when its text is edited over MCP, on the page, in MCP reads and in the VAT201', async () => {
    // Net 140, VAT 15: 10.71%, which worked back from the rate gives 14.99.
    await posted('lead', [['Taxed', 140, 'standard'], ['Other', 0.5, null]], 15, 155, 'pipeline');
    const made = await bill();
    const stored = async () => (await lineRows()).map((x) => [x.line, x.tax, x.cls, x.rate]);
    expect([made.status, await stored()]).toEqual(['draft', [[140, 15, null, 10.71]]]);
    const out = await callTool(pool, { co: company, owner: admin } as never, updateSupplierInvoiceTool,
      { invoice_id: made.id, lines: [{ description: 'Stationery', quantity: 1, unit_price: 140, tax_rate: 10.71 }] });
    expect([out.isError, out.isError ? out.text : '']).toEqual([false, '']);
    expect((await lineRows()).map((x) => [x.d, x.line, x.tax, x.cls, x.rate])).toEqual([['Stationery', 140, 15, null, 10.71]]);
    expect([(await bill()).tax, (await bill()).total]).toEqual([15, 155]);
    const page = await call(billDetail, 'GET', { id: made.id });
    expect((page.body.data as unknown as { taxAmount: number }).taxAmount).toBe(15);
    expect((await call(billAction, 'POST', {}, { action: 'approve', invoiceId: made.id })).statusCode).toBe(200);
    const report = await generateVAT201(company, '2026-11-01', '2026-11-30');
    expect([report.field10_totalInputVAT, report.inputInvoices.map((i) => i.vatAmount)]).toEqual([15, [15]]);
    expect(await gl()).toEqual(journal(15, 155));
  }, 120_000);
});
