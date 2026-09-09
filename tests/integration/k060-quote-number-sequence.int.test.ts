/**
 * K-060 adjacent cases for per-company quote numbering.
 *
 * 1. Numeric ordering: `QUO-00010` sorts BELOW `QUO-00009` as text, and a
 *    back-dated row is newest by `created_at` while lowest by number. The old
 *    `ORDER BY created_at DESC` picked the wrong row on both counts.
 * 2. Imported/legacy numbers that are not `QUO-<digits>` must not be parsed
 *    (`parseInt('LEGACY') || 0` restarted the sequence at QUO-00001).
 * 3. Two concurrent creates in the SAME company on two pool clients must not
 *    both take one number — the loser hits the migration-628 unique index and
 *    retries inside its savepoint.
 * 4. A second company is untouched by any of it.
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { als } from '../../src/lib/als';
import { createQuote } from '../../src/modules/accounting/services/ar/quoteService';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const companyA = crypto.randomUUID(), companyB = crypto.randomUUID();
const user = crypto.randomUUID();

async function seedQuote(companyId: string, quoteNumber: string, createdAt: string) {
  await pool.query(
    `INSERT INTO customer_quotes(id,company_id,quote_number,customer_name,quote_date,status,subtotal,tax_amount,total,created_by,created_at)
     VALUES(gen_random_uuid(),$1,$2,'K060 seed',CURRENT_DATE,'draft',0,0,0,$3,$4)`,
    [companyId, quoteNumber, user, createdAt],
  );
}

/** Runs fn on its own connection inside the request-shaped tx withAuth builds. */
async function asRequest<T>(companyId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE app_user');
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user })]);
    await client.query("SELECT set_config('app.current_company_id', $1, true)", [companyId]);
    const out = await als.run({ client, userId: user, companyId, claims: { sub: user } }, () => fn(client));
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

const newQuote = (name: string) => createQuote(
  companyA,
  { customerName: name, lines: [{ description: 'Work', quantity: 1, unitPrice: 100 }] },
  user,
);

beforeAll(async () => {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2),($3,$4)', [companyA, 'K060seq A', companyB, 'K060seq B']);
  await pool.query("INSERT INTO users(id,email,role,is_active) VALUES($1,$2,'admin',true)", [user, `${user}@test.local`]);
  await pool.query("INSERT INTO company_users(id,company_id,user_id,role) VALUES(gen_random_uuid(),$1,$2,'admin'),(gen_random_uuid(),$3,$2,'admin')", [companyA, user, companyB]);
});

afterAll(async () => {
  try {
    await pool.query('DELETE FROM customer_quote_lines WHERE quote_id IN (SELECT id FROM customer_quotes WHERE company_id = ANY($1))', [[companyA, companyB]]);
    await pool.query('DELETE FROM customer_quotes WHERE company_id = ANY($1)', [[companyA, companyB]]);
    await pool.query('DELETE FROM company_users WHERE user_id=$1', [user]);
    await pool.query('DELETE FROM companies WHERE id = ANY($1)', [[companyA, companyB]]);
    await pool.query('DELETE FROM users WHERE id=$1', [user]);
  } finally { await pool.end(); }
});

it('continues from the highest NUMBER, not the newest row or the highest text', async () => {
  await seedQuote(companyA, 'QUO-00010', '2026-01-01T08:00:00Z');
  await seedQuote(companyA, 'QUO-00009', '2026-02-01T08:00:00Z'); // newer row, lower number
  await seedQuote(companyA, 'LEGACY-7', '2026-03-01T08:00:00Z');  // unparseable, newest of all
  const quote = await asRequest(companyA, () => newQuote('K060 numeric'));
  expect(quote.quoteNumber).toBe('QUO-00011');
});

it('gives two interleaved creates in one company two different numbers', async () => {
  // Deterministic interleave, not a hope that Promise.all overlaps: B reads the
  // sequence while A's insert is still uncommitted, so both compute QUO-00012.
  // B's INSERT blocks on the unique index until A commits, then raises 23505.
  const a = await pool.connect();
  let first = '';
  let second = '';
  try {
    await a.query('BEGIN');
    await a.query('SET LOCAL ROLE app_user');
    await a.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user })]);
    await a.query("SELECT set_config('app.current_company_id', $1, true)", [companyA]);
    const quoteA = await als.run({ client: a, userId: user, companyId: companyA, claims: { sub: user } },
      () => newQuote('K060 race A'));
    first = quoteA.quoteNumber;
    const pending = asRequest(companyA, () => newQuote('K060 race B'));
    await new Promise((r) => setTimeout(r, 300)); // B is now blocked on the index
    await a.query('COMMIT');
    second = (await pending).quoteNumber;
  } finally {
    a.release();
  }
  expect(first).toBe('QUO-00012');
  expect(second).toBe('QUO-00013');
  const { rows } = await pool.query(
    'SELECT quote_number, COUNT(*)::int AS c FROM customer_quotes WHERE company_id=$1 GROUP BY 1 HAVING COUNT(*) > 1', [companyA]);
  expect(rows).toEqual([]);
});

it("leaves the other company's sequence at its own start", async () => {
  const quote = await asRequest(companyB, () => createQuote(
    companyB, { customerName: 'K060 B', lines: [{ description: 'Work', quantity: 1, unitPrice: 100 }] }, user));
  expect(quote.quoteNumber).toBe('QUO-00001');
});
