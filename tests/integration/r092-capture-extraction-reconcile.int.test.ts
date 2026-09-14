/**
 * R-092: a captured supplier invoice whose figures do not reconcile is never
 * approved with nobody looking, and its draft never carries lines that
 * contradict it. Proved against the DB, by outcome:
 *
 *   - the K-072 round-34 column layout (`Item Qty Excl VAT Incl`), read as
 *     qty 1000 x 150: `ai-invoice-pipeline` used to APPROVE it carrying 487 500
 *     of lines on a 2 875 bill; now a DRAFT with one line at the net and the
 *     reason, which a person approves through the action route at the right
 *     amounts, and which the MCP approve tools refuse;
 *   - a model that read the subtotal as the total (2 226.14 of 2 487.00) and a
 *     model that read the line columns shifted: drafts, refused to an agent;
 *   - `capture/[id]/post`: the same column page is a draft, not approved, and
 *     its drafts now carry their lines, so a person can approve one and the
 *     journal balances to the document total (it wrote no lines at all);
 *   - the other direction: honest column pages (a code column, net lines, gross
 *     lines) are still approved, with their lines as read.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { SignJWT } from 'jose';
import pipeline from '../../pages/api/accounting/ai-invoice-pipeline';
import post from '../../pages/api/accounting/capture/[id]/post';
import action from '../../pages/api/accounting/supplier-invoices-action';
import { assertDisposable, request, response } from './mfa-impersonation-postgres.helpers';
import { als } from '@/lib/als';
import { clearSystemAccountCache } from '@/modules/accounting/services/gl/systemAccountResolver';
import { extractFromText } from '@/modules/accounting/services/core/ocrService';
import { UNRECONCILED_NOTE } from '@/modules/accounting/services/core/aiInvoicePipelineService';
import { approveSupplierInvoiceTool } from '@/lib/mcp/tools/writeSupplierInvoices';
import { bulkApproveSupplierInvoicesTool } from '@/lib/mcp/tools/writeBulkApproveSupplierInvoices';
import type { McpToolContext, McpToolResult } from '@/lib/mcp/types';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const company = crypto.randomUUID();
const admin = crypto.randomUUID();
let token = '';
// Its own client address: the pipeline's AI rate limit counts per IP in the shared fixture DB (20 per 15 min).
const ip = `127.92.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
const ctx = { userId: admin, companyId: company, scopes: ['write:invoices', 'write:post'], tokenJti: 'jti', oauthAppId: null } as McpToolContext;
const UNRECONCILED = /do not reconcile/;
const HDR = (vendor: string, date: string) => `${vendor}\nTAX INVOICE\nDate: ${date}\n`;
const li = (description: string, quantity: number | null, unitPrice: number | null, total: number | null) =>
  ({ description, quantity, unitPrice, total, vatAmount: null, vatClassification: null, glAccountSuggestion: null });

/** A page read by the text reader and stored as the model's own read, as the K-072 reviewers seeded it. */
async function fromText(text: string, vendorName: string) {
  return { ...(await extractFromText(text)), documentType: 'invoice', vendorName, confidence: 0.99, extractionMethod: 'vlm' };
}

async function seed(extracted: Record<string, unknown>): Promise<string> {
  const id = crypto.randomUUID();
  await pool.query(`INSERT INTO captured_documents(id,company_id,file_name,file_type,extracted_data,status)
    VALUES($1,$2,$3,'pdf',$4::jsonb,'pending')`,
  [id, company, `r092-${id}.pdf`, JSON.stringify({ confidence: 0.99, warnings: [], extractionMethod: 'vlm', documentType: 'invoice',
    date: '2026-05-12', ...extracted, referenceNumber: id.slice(0, 8) })]);
  return id;
}

async function call(handler: typeof pipeline, query: Record<string, string>, body: unknown) {
  const req = request({ 'sb-access-token': token, active_company_id: company }, 'POST') as never as { url: string; body: unknown; query: object };
  req.url = '/api/accounting/r092';
  req.query = query;
  req.body = body;
  (req as never as { socket: { remoteAddress: string } }).socket = { remoteAddress: ip };
  const result = response();
  await handler(req as never, result.res);
  return result.state;
}

async function viaPipeline(documentId: string) {
  const routed = await call(pipeline, {}, { documentId });
  expect(routed.statusCode, JSON.stringify(routed.body)).toBe(200);
  return bill(documentId);
}

async function bill(documentId: string) {
  const { rows } = await pool.query(`SELECT si.id, si.status, si.total_amount::float8 AS total, si.tax_amount::float8 AS tax, si.notes,
      (SELECT array_agg(line_total::float8 ORDER BY line_total) FROM supplier_invoice_items WHERE supplier_invoice_id = si.id) AS lines
    FROM supplier_invoices si WHERE si.company_id=$1 AND si.source_document_id=$2`, [company, documentId]);
  return rows[0] as { id: string; status: string; total: number; tax: number; notes: string | null; lines: number[] | null };
}

async function tool(fn: () => Promise<McpToolResult>): Promise<McpToolResult> {
  const client: PoolClient = await pool.connect();
  await client.query('BEGIN');
  try {
    const out = await als.run({ client, userId: admin, companyId: company, claims: {} } as never, fn);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally { client.release(); }
}

async function expectAgentRefused(invoiceId: string) {
  const single = await tool(() => approveSupplierInvoiceTool.handler({ invoice_id: invoiceId, idempotency_key: crypto.randomUUID() }, ctx));
  expect(single.content[0]!.text).toMatch(UNRECONCILED);
  const bulk = await tool(() => bulkApproveSupplierInvoicesTool.handler({ invoice_ids: [invoiceId], idempotency_key: crypto.randomUUID() }, ctx));
  expect(bulk.content[0]!.text).toMatch(UNRECONCILED);
  expect((await pool.query('SELECT status, gl_journal_entry_id FROM supplier_invoices WHERE id=$1', [invoiceId])).rows[0])
    .toEqual({ status: 'draft', gl_journal_entry_id: null });
}

/** Debits per account subtype and the payable credit of the bill's journal. */
async function journal(invoiceId: string) {
  const { rows } = await pool.query(`SELECT a.account_subtype AS subtype, SUM(jl.debit)::float8 AS dr, SUM(jl.credit)::float8 AS cr
    FROM supplier_invoices si JOIN gl_journal_lines jl ON jl.journal_entry_id = si.gl_journal_entry_id
    JOIN gl_accounts a ON a.id = jl.gl_account_id WHERE si.id=$1 GROUP BY a.account_subtype ORDER BY 1`, [invoiceId]);
  return rows;
}

beforeAll(async () => {
  await pool.query("INSERT INTO companies(id,name) VALUES($1,'R092 capture extraction')", [company]);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [admin, `${admin}@test.local`]);
  await pool.query('INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,$3)', [company, admin, 'admin']);
  await pool.query(`INSERT INTO fiscal_periods(company_id,period_name,period_number,fiscal_year,start_date,end_date,status)
    VALUES($1,'R092 FY',1,2026,'2026-01-01','2026-12-31','open')`, [company]);
  for (const [code, name, type, subtype, normal] of [['6000', 'R092 Expense', 'expense', 'default_expense', 'debit'],
    ['1300', 'R092 VAT Input', 'asset', 'vat_input', 'debit'], ['2000', 'R092 Payables', 'liability', 'payable', 'credit']]) {
    await pool.query(`INSERT INTO gl_accounts(company_id,account_code,account_name,account_type,account_subtype,normal_balance,
      is_active,is_system_account) VALUES($1,$2,$3,$4,$5,$6,true,true)`, [company, code, name, type, subtype, normal]);
  }
  clearSystemAccountCache(company);
  for (const name of ['Hardware Depot', 'Bosman Foods', 'Build It Rosslyn', 'Office Nation', 'Widget World']) {
    await pool.query('INSERT INTO suppliers(company_id,name,is_active) VALUES($1,$2,true)', [company, name]);
  }
  token = await new SignJWT({ sub: admin, aal: 'aal2' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h')
    .sign(new TextEncoder().encode(process.env.JWT_SECRET));
});

afterAll(async () => {
  try {
    for (const q of ['DELETE FROM gl_journal_lines WHERE company_id=$1', 'UPDATE supplier_invoices SET gl_journal_entry_id=NULL WHERE company_id=$1',
      'DELETE FROM gl_journal_entries WHERE company_id=$1',
      'DELETE FROM supplier_invoice_items WHERE supplier_invoice_id IN (SELECT id FROM supplier_invoices WHERE company_id=$1)',
      'DELETE FROM supplier_coding_history WHERE company_id=$1',
      'DELETE FROM supplier_invoices WHERE company_id=$1', 'DELETE FROM capture_events WHERE company_id=$1',
      'DELETE FROM captured_documents WHERE company_id=$1', 'DELETE FROM suppliers WHERE company_id=$1',
      'DELETE FROM gl_account_balances WHERE gl_account_id IN (SELECT id FROM gl_accounts WHERE company_id=$1)',
      'DELETE FROM gl_accounts WHERE company_id=$1', 'DELETE FROM fiscal_periods WHERE company_id=$1',
      'DELETE FROM company_users WHERE company_id=$1', 'DELETE FROM companies WHERE id=$1']) await pool.query(q, [company]);
    await pool.query('DELETE FROM users WHERE id=$1', [admin]);
    await pool.query('DELETE FROM rate_limit_counters WHERE key = ANY($1::text[])',
      [[`ai:ai-invoice-pipeline:ip:${ip}`, `ai:ai-invoice-pipeline:co:${company}`, `ai:ai-invoice-pipeline:co:${company}:day`]]);
  } finally { await pool.end(); }
});

const COLUMN_PAGE = `${HDR('Hardware Depot', '2026-05-02')}Item Qty Excl VAT Incl\nCement 50kg 10 1000.00 150.00 1150.00\n`
  + 'Paint 20L 1 1500.00 225.00 1725.00\nSub Total 2500.00\nVAT 15% 375.00\nTOTAL 2875.00\n';

it('the r34 column page (qty 1000 x 150): a draft at the net with the reason, approved by a person at the right amounts, refused to an agent', async () => {
  const doc = await seed(await fromText(COLUMN_PAGE, 'Hardware Depot'));
  const draft = await viaPipeline(doc);
  expect(draft).toMatchObject({ status: 'draft', total: 2875, tax: 375, lines: [2500] });
  expect(draft.notes).toContain(UNRECONCILED_NOTE);
  expect(draft.notes).toContain('487500.00');
  await expectAgentRefused(draft.id);

  const approved = await call(action, {}, { action: 'approve', invoiceId: draft.id });
  expect(approved.statusCode, JSON.stringify(approved.body)).toBe(200);
  expect(await journal(draft.id)).toEqual([{ subtype: 'default_expense', dr: 2500, cr: 0 },
    { subtype: 'payable', dr: 0, cr: 2875 }, { subtype: 'vat_input', dr: 375, cr: 0 }]);
});

it.each([
  ['model read the subtotal as the total', '2026-06-01', { subtotal: 2226.14, vatAmount: 260.86, totalAmount: 2226.14, rawText: '',
    lineItems: [li('Cooldrinks', 1, 1806.14, 1806.14), li('Brown bread', 1, 420, 420)] }, 'Bosman Foods', [1965.28]],
  ['model read the columns shifted', '2026-06-10', { subtotal: 2500, vatAmount: 375, totalAmount: 2875, rawText: '',
    lineItems: [li('Cement 50kg', 1000, 150, 1150), li('Paint 20L', 1500, 225, 1725)] }, 'Hardware Depot', [2500]],
  ['model read a consistent pre-tax total the page prints plus its VAT', '2026-06-20', { subtotal: 1965.28, vatAmount: 260.86, totalAmount: 2226.14,
    rawText: `${HDR('Bosman Foods', '2026-05-20')}Cooldrinks\nBrown bread\nSubtotal\nVAT\nTOTAL\n1806.14\n420.00\n2226.14\n260.86\n2487.00\n`,
    lineItems: [li('Cooldrinks', 1, 1806.14, 1806.14), li('Brown bread', 1, 420, 420)] }, 'Bosman Foods', [1965.28]],
])('%s: a draft with one line at the net, refused to an agent', async (_tag, date, extracted, vendorName, lines) => {
  const draft = await viaPipeline(await seed({ ...extracted, vendorName, date }));
  expect(draft).toMatchObject({ status: 'draft', lines });
  expect(draft.notes).toContain(UNRECONCILED_NOTE);
  await expectAgentRefused(draft.id);
});

it('a LEGACY draft the old pipeline left with 487 500 of lines is refused to an agent by a read — it used to throw', async () => {
  const doc = await seed({ vendorName: 'Hardware Depot', subtotal: 2500, vatAmount: 375, totalAmount: 2875, rawText: '',
    lineItems: [li('Cement 50kg', 1000, 150, 1150), li('Paint 20L', 1500, 225, 1725)] });
  const { rows } = await pool.query(`INSERT INTO supplier_invoices(company_id,supplier_id,invoice_number,invoice_date,subtotal,tax_rate,
    tax_amount,total_amount,status,created_by,source_document_id)
    SELECT $1,id,'R092-LEGACY','2026-09-05',2500,15,375,2875,'draft',$2,$3 FROM suppliers WHERE company_id=$1 AND name='Hardware Depot'
    RETURNING id`, [company, admin, doc]);
  await pool.query(`INSERT INTO supplier_invoice_items(supplier_invoice_id,description,quantity,unit_price,tax_rate,tax_amount,line_total)
    VALUES($1,'Cement 50kg',1000,150,15,22500,150000),($1,'Paint 20L',1500,225,15,50625,337500)`, [rows[0].id]);
  await expectAgentRefused(rows[0].id as string);
});

/** A capture event for the document, posted through `capture/[id]/post` (the inbox's posting button). */
async function viaPost(documentId: string) {
  const eventId = crypto.randomUUID();
  await pool.query(`INSERT INTO capture_events(id,company_id,channel,status,captured_document_id) VALUES($1,$2,'api','extracted',$3)`,
    [eventId, company, documentId]);
  const routed = await call(post, { id: eventId }, {});
  expect(routed.statusCode, JSON.stringify(routed.body)).toBe(200);
  return bill(documentId);
}

it('capture/[id]/post: the r34 column page is a draft at the net with the reason, refused to an agent, and a person posts the document\'s amounts', async () => {
  // Its own date: the gate's fuzzy duplicate check (same supplier and amount, ±2 days) answers 409 otherwise.
  const draft = await viaPost(await seed(await fromText(COLUMN_PAGE.replace('2026-05-02', '2026-05-09'), 'Hardware Depot')));
  expect(draft).toMatchObject({ status: 'draft', total: 2875, tax: 375, lines: [2500] });
  expect(draft.notes).toContain(UNRECONCILED_NOTE);
  await expectAgentRefused(draft.id);
  expect((await call(action, {}, { action: 'approve', invoiceId: draft.id })).statusCode).toBe(200);
  expect(await journal(draft.id)).toEqual([{ subtype: 'default_expense', dr: 2500, cr: 0 },
    { subtype: 'payable', dr: 0, cr: 2875 }, { subtype: 'vat_input', dr: 375, cr: 0 }]);
});

it('capture/[id]/post: a model that read the subtotal as the total is a draft with the reason, refused to an agent', async () => {
  const draft = await viaPost(await seed({ vendorName: 'Bosman Foods', date: '2026-06-25', subtotal: 2226.14, vatAmount: 260.86,
    totalAmount: 2226.14, rawText: '', lineItems: [li('Cooldrinks', 1, 1806.14, 1806.14), li('Brown bread', 1, 420, 420)] }));
  expect(draft).toMatchObject({ status: 'draft', lines: [1965.28] });
  expect(draft.notes).toContain('the subtotal read (2226.14) plus the VAT read (260.86) is not the total read (2226.14)');
  await expectAgentRefused(draft.id);
});

// It used to write NO lines, so a person approving any of its drafts got a 400 ("at least 2 lines … not balanced").
it.each([
  ['VAT read', { subtotal: 1250, vatAmount: 187.5, totalAmount: 1437.5, lineItems: [li('Cement 50kg', 10, 95, 950), li('River sand', 1, 300, 300)] },
    '2026-07-15', [300, 950], [{ subtype: 'default_expense', dr: 1250, cr: 0 }, { subtype: 'payable', dr: 0, cr: 1437.5 }, { subtype: 'vat_input', dr: 187.5, cr: 0 }]],
  ['no VAT read', { subtotal: null, vatAmount: null, totalAmount: 1000, lineItems: [li('Consulting', 1, 1000, 1000)] },
    '2026-07-25', [1000], [{ subtype: 'default_expense', dr: 1000, cr: 0 }, { subtype: 'payable', dr: 0, cr: 1000 }]],
])('capture/[id]/post (%s): its draft carries its lines and a person approves it, the journal balancing to the document total', async (_tag, figures, date, lines, posted) => {
  // A low-confidence read, so the route drafts it for a person rather than approving it.
  const draft = await viaPost(await seed({ ...figures, vendorName: 'Build It Rosslyn', date, rawText: '', confidence: 0.5 }));
  expect(draft).toMatchObject({ status: 'draft', lines });
  const approved = await call(action, {}, { action: 'approve', invoiceId: draft.id });
  expect(approved.statusCode, JSON.stringify(approved.body)).toBe(200);
  expect(await journal(draft.id)).toEqual(posted);
});

it.each([
  ['a code column', `${HDR('Build It Rosslyn', '2026-07-01')}Code Description Qty Price Total\nA123 Cement 50kg 10 95.00 950.00\n`
    + 'B456 River sand 1 450.00 450.00\nSub Total 1400.00\nVAT 15% 210.00\nTotal 1610.00\n', 'Build It Rosslyn', [450, 950]],
  ['three priced lines', `${HDR('Office Nation', '2026-07-02')}Desk 2 1500.00 3000.00\nChair 4 400.00 1600.00\nLamp 2 200.00 400.00\n`
    + 'Sub Total 5000.00\nVAT 15% 750.00\nTotal 5750.00\n', 'Office Nation', [400, 1600, 3000]],
])('the other direction: %s is still approved, its lines as read', async (_tag, text, vendorName, lines) => {
  const approved = await viaPipeline(await seed(await fromText(text, vendorName)));
  expect(approved).toMatchObject({ status: 'approved', lines, notes: null });
});

it.each([
  ['net lines', { subtotal: 2500, vatAmount: 375, totalAmount: 2875, lineItems: [li('Widget A', 10, 100, 1000), li('Widget B', 1, 1500, 1500)] }, [1000, 1500]],
  ['gross lines', { subtotal: 2500, vatAmount: 375, totalAmount: 2875, lineItems: [li('Widget C', 10, 115, 1150), li('Widget D', 1, 1725, 1725)] }, [1150, 1725]],
  // A zero-quantity back-order line adds nothing; it is not drafted.
  ['service line beside a back-order line', { subtotal: 1000, vatAmount: 150, totalAmount: 1150, lineItems: [li('Service', 1, 1000, 1000), li('Back order', 0, 50, 0)] }, [1000]],
])('the other direction: a model\'s %s are still approved as read', async (tag, extracted, lines) => {
  const date = { 'net lines': '2026-08-01', 'gross lines': '2026-08-20' }[tag] ?? '2026-09-01';
  const approved = await viaPipeline(await seed({ ...extracted, vendorName: 'Widget World', rawText: '', date }));
  expect(approved).toMatchObject({ status: 'approved', lines, notes: null });
});
