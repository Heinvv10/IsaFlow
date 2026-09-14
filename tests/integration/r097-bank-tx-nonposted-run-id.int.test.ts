/**
 * R-097 — bank_tx_nonposted_unlinked (675) lists the accounting-link columns
 * a non-posted feed row must carry NULL but omits auto_post_run_id, so an
 * INSERT of a 'pending' row can carry a real auto-post run id (the matching
 * UPDATE is already refused by trigger bank_tx_feed_state_guard — this is
 * the INSERT gap the trigger never sees). Migration 693 replaces the CHECK
 * to also require auto_post_run_id IS NULL outside 'posted'.
 *
 * Every real writer of auto_post_run_id (autoPostGateService.ts) only
 * UPDATEs an already-'posted' row, so the fix must not touch that path —
 * proven here by admitting a posted INSERT that carries a run id alongside
 * the pending INSERT the fixture drives through insertFeedRow's own shape.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const company = crypto.randomUUID();
const bankAccount = crypto.randomUUID();
const conn = crypto.randomUUID();
const run = crypto.randomUUID();

beforeAll(async () => {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [company, 'R097 co']);
  await pool.query(
    `INSERT INTO gl_accounts(id,company_id,account_code,account_name,account_type,account_subtype,normal_balance,is_active)
     VALUES($1,$2,'R097B','R097 Bank','asset','bank','debit',true)`,
    [bankAccount, company],
  );
  await pool.query(
    `INSERT INTO bank_feed_connections(id,bank_account_id,company_id,provider) VALUES($1,$2,$3,'stitch')`,
    [conn, bankAccount, company],
  );
  await pool.query(
    `INSERT INTO bank_auto_post_runs(id,company_id,source,min_confidence,amount_cap)
     VALUES($1,$2,'import',0.9,1000)`,
    [run, company],
  );
});

afterAll(async () => {
  await pool.query('DELETE FROM bank_transactions WHERE company_id = $1', [company]);
  await pool.query('DELETE FROM bank_auto_post_runs WHERE id = $1', [run]);
  await pool.query('DELETE FROM bank_feed_connections WHERE id = $1', [conn]);
  await pool.query('DELETE FROM gl_accounts WHERE id = $1', [bankAccount]);
  await pool.query('DELETE FROM companies WHERE id = $1', [company]);
  await pool.end();
});

async function insertRow(feedState: string, providerId: string, opts: { runId?: string } = {}) {
  return pool.query(
    `INSERT INTO bank_transactions
       (company_id, bank_account_id, transaction_date, amount, description, status,
        bank_feed_connection_id, provider_transaction_id, feed_state, auto_post_run_id)
     VALUES ($1,$2,'2026-05-01',-10,'R097',$3,$4,$5,$6,$7) RETURNING id`,
    [company, bankAccount, feedState === 'posted' ? 'matched' : 'imported', conn, providerId, feedState, opts.runId ?? null],
  );
}

describe('bank_tx_nonposted_unlinked includes auto_post_run_id (R-097, migration 693)', () => {
  it('refuses a pending INSERT carrying an auto-post run id', async () => {
    await expect(insertRow('pending', 'r097-p1', { runId: run }))
      .rejects.toThrow(/bank_tx_nonposted_unlinked/);
  });

  it('admits a pending INSERT with no run id — the shape insertFeedRow actually writes', async () => {
    const { rows } = await insertRow('pending', 'r097-p2');
    expect(rows).toHaveLength(1);
  });

  it('admits a posted INSERT carrying a run id — the shape a posted/backfilled row can have', async () => {
    const { rows } = await insertRow('posted', 'r097-p3', { runId: run });
    expect(rows).toHaveLength(1);
  });

  it('still refuses a pending INSERT carrying any of the pre-existing linked columns (no regression)', async () => {
    await expect(pool.query(
      `INSERT INTO bank_transactions
         (company_id, bank_account_id, transaction_date, amount, description, status,
          bank_feed_connection_id, provider_transaction_id, feed_state, allocation_type)
       VALUES ($1,$2,'2026-05-01',-10,'R097','imported',$3,'r097-p4','pending','account')`,
      [company, bankAccount, conn],
    )).rejects.toThrow(/bank_tx_nonposted_unlinked/);
  });
});
