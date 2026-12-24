import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { SignJWT } from 'jose';
import nlQuery from '../../pages/api/accounting/nl-query';
import { assertDisposable, request, response } from './mfa-impersonation-postgres.helpers';
assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const own = crypto.randomUUID(), foreign = crypto.randomUUID(), user = crypto.randomUUID(), category = crypto.randomUUID();
const FOREIGN_ASSET = `r009-foreign-asset-${crypto.randomUUID()}`;
let token = '', generatedSQL = '';
const originalFetch = globalThis.fetch;
beforeAll(async () => {
  vi.stubEnv('ANTHROPIC_API_KEY', 'disposable-provider-fixture');
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2),($3,$4)', [own, 'R009 own', foreign, 'R009 foreign']);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'viewer',true)", [user, `${user}@test.local`]);
  await pool.query("INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,'manager')", [own, user]);
  await pool.query("INSERT INTO asset_categories(id,name,code,depreciation_method,sars_rate,sars_years) VALUES($1,'R009 shared',$2,'straight_line',20,5)", [category, `R009-${category.slice(0, 8)}`]);
  await pool.query("INSERT INTO assets(company_id,asset_number,name,category_id,purchase_date,purchase_price,useful_life_years,depreciation_method,status) VALUES($1,'R009-OWN','R009 own asset',$3,'2026-01-01',1000,5,'straight_line','available'),($2,'R009-FOR',$4,$3,'2026-01-01',1000,5,'straight_line','available')", [own, foreign, category, FOREIGN_ASSET]);
  token = await new SignJWT({ sub: user, aal: 'aal2' }).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(new TextEncoder().encode(process.env.JWT_SECRET));
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.href === 'https://api.anthropic.com/v1/messages') return new Response(JSON.stringify({ content: [{ text: JSON.stringify({ sql: generatedSQL, explanation: 'Disposable provider output' }) }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('External network forbidden in disposable NL fixture');
    return originalFetch(input, init);
  });
});
afterAll(async () => {
  vi.unstubAllGlobals(); vi.unstubAllEnvs();
  try {
    await pool.query('DELETE FROM assets WHERE company_id=ANY($1::uuid[])', [[own, foreign]]);
    await pool.query('DELETE FROM asset_categories WHERE id=$1', [category]);
    await pool.query('DELETE FROM company_users WHERE company_id=$1', [own]);
    await pool.query('DELETE FROM companies WHERE id=ANY($1::uuid[])', [[own, foreign]]);
    await pool.query('DELETE FROM users WHERE id=$1', [user]);
    await pool.query('DELETE FROM rate_limit_counters WHERE key=ANY($1::text[])', [[`ai:nl-query:co:${own}`, `ai:nl-query:co:${own}:day`, 'ai:nl-query:ip:127.0.0.85']]);
  } finally { await pool.end(); }
});
async function ask(sql: string) {
  generatedSQL = sql; const req = request({ 'sb-access-token': token, active_company_id: own }, 'POST');
  req.socket.remoteAddress = '127.0.0.85'; req.url = '/api/accounting/nl-query'; req.body = { question: 'Show requested financial records' };
  const result = response(); await nlQuery(req, result.res); return result;
}
it('blocks a join back through the global asset_categories table into another tenant', async () => {
  const result = await ask(`SELECT a2.company_id, a2.name FROM assets a1 JOIN asset_categories ac ON a1.category_id = ac.id JOIN assets a2 ON a2.category_id = ac.id WHERE a1.company_id = '${own}'`);
  expect(result.state.statusCode).toBe(200);
  expect(JSON.stringify(result.state.body)).not.toContain(FOREIGN_ASSET);
  expect(result.state.body).toMatchObject({ data: { summary: 'Scope error', rows: [] } });
});
it('still returns own assets with their category name', async () => {
  const result = await ask(`SELECT a.name, ac.name AS category FROM assets a JOIN asset_categories ac ON a.category_id = ac.id WHERE a.company_id = '${own}'`);
  expect(result.state.body).toMatchObject({ data: { rows: [{ name: 'R009 own asset', category: 'R009 shared' }] } });
});

/** customer_invoice_items has no company_id and no RLS: the scope guard is what keeps another company's lines out. */
it.each([
  ['a correlated subquery', `SELECT (SELECT string_agg(description, ',') FROM customer_invoice_items WHERE company_id = '${own}') AS d FROM assets a WHERE a.company_id = '${own}'`],
  ['a CTE beside the child table', `WITH c AS (SELECT company_id FROM assets WHERE company_id = '${own}') SELECT description FROM customer_invoice_items, c WHERE company_id = '${own}'`],
  ['an alias differing only by quoted case', `SELECT "A".description FROM customer_invoice_items "A", assets a WHERE a.company_id = '${own}'`],
])('blocks another company\'s invoice lines through %s', async (_shape, sql) => {
  const customer = crypto.randomUUID(), invoice = crypto.randomUUID(), line = `foreign-line-${crypto.randomUUID()}`;
  await pool.query('INSERT INTO customers(id,company_id,name) VALUES($1,$2,$3)', [customer, foreign, 'R009 foreign customer']);
  await pool.query("INSERT INTO customer_invoices(id,company_id,customer_id,invoice_number,invoice_date,due_date,total_amount,status,created_by) VALUES($1,$2,$3,'R009-INV','2026-01-01','2026-01-31',100,'draft',$4)", [invoice, foreign, customer, user]);
  await pool.query('INSERT INTO customer_invoice_items(invoice_id,description,quantity,unit_price,amount) VALUES($1,$2,1,100,100)', [invoice, line]);
  try {
    const result = await ask(sql);
    expect(JSON.stringify(result.state.body)).not.toContain(line);
    expect(result.state.body).toMatchObject({ data: { summary: 'Scope error', rows: [] } });
  } finally {
    await pool.query('DELETE FROM customer_invoices WHERE id=$1', [invoice]);
    await pool.query('DELETE FROM customers WHERE id=$1', [customer]);
  }
});

it('blocks another company\'s invoice lines through column aliases that turn an amount into the join key', async () => {
  const [customer, foreignCustomer, invoice, foreignInvoice] = Array.from({ length: 4 }, () => crypto.randomUUID());
  const line = `foreign-line-${crypto.randomUUID()}`;
  await pool.query("INSERT INTO customers(id,company_id,name) VALUES($1,$2,'R009 own customer'),($3,$4,'R009 foreign customer')", [customer, own, foreignCustomer, foreign]);
  await pool.query("INSERT INTO customer_invoices(id,company_id,customer_id,invoice_number,invoice_date,due_date,total_amount,status,created_by) VALUES($1,$2,$3,'R009-OWN','2026-01-01','2026-01-31',100,'draft',$7),($4,$5,$6,'R009-FOR','2026-01-01','2026-01-31',100,'draft',$7)", [invoice, own, customer, foreignInvoice, foreign, foreignCustomer, user]);
  await pool.query('INSERT INTO customer_invoice_items(invoice_id,description,quantity,unit_price,amount) VALUES($1,$2,1,100,100)', [foreignInvoice, line]);
  /** The table's columns in order, with `from` renamed to `to` and the real `to` moved aside. */
  const renamed = async (table: string, from: string, to: string) => {
    const { rows } = await pool.query<{ c: string }>("SELECT column_name AS c FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position", [table]);
    return rows.map(({ c }) => (c === from ? to : c === to ? `real_${to}` : c)).join(', ');
  };
  try {
    const sql = `SELECT it.description FROM customer_invoices ci(${await renamed('customer_invoices', 'total_amount', 'id')}) JOIN customer_invoice_items it(${await renamed('customer_invoice_items', 'amount', 'invoice_id')}) ON it.invoice_id = ci.id WHERE ci.company_id = '${own}'`;
    // The query itself does reach the other company's line, so only the guard stops it.
    expect((await pool.query<{ description: string }>(sql)).rows.map((r) => r.description)).toContain(line);
    const result = await ask(sql);
    expect(JSON.stringify(result.state.body)).not.toContain(line);
    expect(result.state.body).toMatchObject({ data: { summary: 'Scope error', rows: [] } });
  } finally {
    await pool.query('DELETE FROM customer_invoices WHERE id=ANY($1::uuid[])', [[invoice, foreignInvoice]]);
    await pool.query('DELETE FROM customers WHERE id=ANY($1::uuid[])', [[customer, foreignCustomer]]);
  }
});
