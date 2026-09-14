/**
 * R-092 fixture: one company with the seeded posting accounts, the two capture
 * routes, the person's approve action and both MCP approve tools, against the
 * fixture DB. Each test file gets its own company, admin and client address
 * (the pipeline's AI rate limit counts per IP in the shared DB, 20 per 15 min).
 */
import { expect } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { SignJWT } from 'jose';
import pipeline from '../../../pages/api/accounting/ai-invoice-pipeline';
import post from '../../../pages/api/accounting/capture/[id]/post';
import action from '../../../pages/api/accounting/supplier-invoices-action';
import { request, response } from '../mfa-impersonation-postgres.helpers';
import { als } from '@/lib/als';
import { clearSystemAccountCache } from '@/modules/accounting/services/gl/systemAccountResolver';
import { extractFromText } from '@/modules/accounting/services/core/ocrService';
import { approveSupplierInvoiceTool } from '@/lib/mcp/tools/writeSupplierInvoices';
import { bulkApproveSupplierInvoicesTool } from '@/lib/mcp/tools/writeBulkApproveSupplierInvoices';
import type { McpToolContext, McpToolResult } from '@/lib/mcp/types';

export const HDR = (vendor: string, date: string) => `${vendor}\nTAX INVOICE\nDate: ${date}\n`;
export const li = (description: string, quantity: number | null, unitPrice: number | null, total: number | null) =>
  ({ description, quantity, unitPrice, total, vatAmount: null, vatClassification: null, glAccountSuggestion: null });

export type Bill = { id: string; status: string; total: number; tax: number; notes: string | null; lines: number[] | null };

export function r092CaptureFixture(tag: string, suppliers: readonly string[]) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const company = crypto.randomUUID();
  const admin = crypto.randomUUID();
  const ip = `127.92.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
  const ctx = { userId: admin, companyId: company, scopes: ['write:invoices', 'write:post'], tokenJti: 'jti', oauthAppId: null } as McpToolContext;
  let token = '';

  /** A page read by the text reader and stored as the model's own read, as the K-072 reviewers seeded it. */
  const fromText = async (text: string, vendorName: string) =>
    ({ ...(await extractFromText(text)), documentType: 'invoice', vendorName, confidence: 0.99, extractionMethod: 'vlm' });

  async function seed(extracted: Record<string, unknown>): Promise<string> {
    const id = crypto.randomUUID();
    await pool.query(`INSERT INTO captured_documents(id,company_id,file_name,file_type,extracted_data,status)
      VALUES($1,$2,$3,'pdf',$4::jsonb,'pending')`,
    [id, company, `${tag}-${id}.pdf`, JSON.stringify({ confidence: 0.99, warnings: [], extractionMethod: 'vlm', documentType: 'invoice',
      date: '2026-05-12', ...extracted, referenceNumber: id.slice(0, 8) })]);
    return id;
  }

  async function call(handler: typeof pipeline, query: Record<string, string>, body: unknown) {
    const req = request({ 'sb-access-token': token, active_company_id: company }, 'POST') as never as { url: string; body: unknown; query: object };
    req.url = `/api/accounting/${tag}`;
    req.query = query;
    req.body = body;
    (req as never as { socket: { remoteAddress: string } }).socket = { remoteAddress: ip };
    const result = response();
    await handler(req as never, result.res);
    return result.state;
  }

  async function bill(documentId: string): Promise<Bill> {
    const { rows } = await pool.query(`SELECT si.id, si.status, si.total_amount::float8 AS total, si.tax_amount::float8 AS tax, si.notes,
        (SELECT array_agg(line_total::float8 ORDER BY line_total) FROM supplier_invoice_items WHERE supplier_invoice_id = si.id) AS lines
      FROM supplier_invoices si WHERE si.company_id=$1 AND si.source_document_id=$2`, [company, documentId]);
    return rows[0] as Bill;
  }

  async function viaPipeline(documentId: string): Promise<Bill> {
    const routed = await call(pipeline, {}, { documentId });
    expect(routed.statusCode, JSON.stringify(routed.body)).toBe(200);
    return bill(documentId);
  }

  /** A capture event for the document, posted through `capture/[id]/post` (the inbox's posting button). */
  async function viaPost(documentId: string): Promise<Bill> {
    const eventId = crypto.randomUUID();
    await pool.query(`INSERT INTO capture_events(id,company_id,channel,status,captured_document_id) VALUES($1,$2,'api','extracted',$3)`,
      [eventId, company, documentId]);
    const routed = await call(post, { id: eventId }, {});
    expect(routed.statusCode, JSON.stringify(routed.body)).toBe(200);
    return bill(documentId);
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

  /** Both MCP approve tools refuse it with `reason`, and it stays a draft with no journal. */
  async function expectAgentRefused(invoiceId: string, reason: RegExp) {
    const single = await tool(() => approveSupplierInvoiceTool.handler({ invoice_id: invoiceId, idempotency_key: crypto.randomUUID() }, ctx));
    expect(single.content[0]!.text).toMatch(reason);
    const bulk = await tool(() => bulkApproveSupplierInvoicesTool.handler({ invoice_ids: [invoiceId], idempotency_key: crypto.randomUUID() }, ctx));
    expect(bulk.content[0]!.text).toMatch(reason);
    expect((await pool.query('SELECT status, gl_journal_entry_id FROM supplier_invoices WHERE id=$1', [invoiceId])).rows[0])
      .toEqual({ status: 'draft', gl_journal_entry_id: null });
  }

  const approveAsAgent = (invoiceId: string) =>
    tool(() => approveSupplierInvoiceTool.handler({ invoice_id: invoiceId, idempotency_key: crypto.randomUUID() }, ctx));
  const approveAsPerson = (invoiceId: string) => call(action, {}, { action: 'approve', invoiceId });

  /** Debits per account subtype and the payable credit of the bill's journal. */
  async function journal(invoiceId: string) {
    const { rows } = await pool.query(`SELECT a.account_subtype AS subtype, SUM(jl.debit)::float8 AS dr, SUM(jl.credit)::float8 AS cr
      FROM supplier_invoices si JOIN gl_journal_lines jl ON jl.journal_entry_id = si.gl_journal_entry_id
      JOIN gl_accounts a ON a.id = jl.gl_account_id WHERE si.id=$1 GROUP BY a.account_subtype ORDER BY 1`, [invoiceId]);
    return rows;
  }

  async function setUp() {
    await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [company, `${tag} capture`]);
    await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [admin, `${admin}@test.local`]);
    await pool.query('INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,$3)', [company, admin, 'admin']);
    await pool.query(`INSERT INTO fiscal_periods(company_id,period_name,period_number,fiscal_year,start_date,end_date,status)
      VALUES($1,'FY',1,2026,'2026-01-01','2026-12-31','open')`, [company]);
    for (const [code, name, type, subtype, normal] of [['6000', 'Expense', 'expense', 'default_expense', 'debit'],
      ['1300', 'VAT Input', 'asset', 'vat_input', 'debit'], ['2000', 'Payables', 'liability', 'payable', 'credit']]) {
      await pool.query(`INSERT INTO gl_accounts(company_id,account_code,account_name,account_type,account_subtype,normal_balance,
        is_active,is_system_account) VALUES($1,$2,$3,$4,$5,$6,true,true)`, [company, code, `${tag} ${name}`, type, subtype, normal]);
    }
    clearSystemAccountCache(company);
    for (const name of suppliers) await pool.query('INSERT INTO suppliers(company_id,name,is_active) VALUES($1,$2,true)', [company, name]);
    token = await new SignJWT({ sub: admin, aal: 'aal2' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h')
      .sign(new TextEncoder().encode(process.env.JWT_SECRET));
  }

  async function tearDown() {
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
  }

  return { pool, company, admin, fromText, seed, bill, viaPipeline, viaPost, expectAgentRefused, approveAsAgent, approveAsPerson, journal, setUp, tearDown };
}
