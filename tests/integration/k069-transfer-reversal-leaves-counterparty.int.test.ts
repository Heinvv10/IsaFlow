/**
 * K-069 — RED. Allocating one leg of an inter-account transfer settles the
 * OPPOSITE bank's statement line too: `allocateTransaction` calls
 * `autoLinkCounterpartyTransfer` (bankAllocationService.ts:519-523 on
 * origin/master), which sets the counterparty row to `status='allocated'` with
 * `matched_journal_line_id`, `counterparty_account_id` and
 * `transfer_journal_entry_id` pointing at the same journal
 * (bankTransferAutoLink.ts:81-100).
 *
 * `reverseReconciledTransaction` (bankAllocationService.ts:674-755) reverses
 * that journal and resets exactly ONE row — `WHERE id = ${bankTxId}`
 * (line 740). Nothing touches the counterparty. And the reset column list
 * clears `allocation_type` and `matched_journal_line_id` but NOT
 * `counterparty_account_id` or `transfer_journal_entry_id`, on either row.
 *
 * Two consequences, both asserted below:
 *  1. the counterparty line stays `allocated` against a journal that has been
 *     contra'd, so it never returns to the feed for re-allocation; and
 *  2. re-allocating the transfer is then refused by the duplicate guard at
 *     lines 210-226, which looks for exactly `counterparty_account_id = <this
 *     bank> AND transfer_journal_entry_id IS NOT NULL` on the opposite feed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { randomUUID } from 'crypto';
import { als } from '@/lib/als';
import { sql } from '@/lib/neon';
import {
  allocateTransaction,
  reverseReconciledTransaction,
} from '@/modules/accounting/services/bank/bankAllocationService';

const DATABASE_URL = process.env.DATABASE_URL;
const describeIfDb = DATABASE_URL ? describe : describe.skip;

const COMPANY = randomUUID();
const USER = randomUUID();
const TAG = `K069-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

let pool: Pool;
let bankA: string;
let bankB: string;

function run<T>(c: PoolClient, fn: () => Promise<T>): Promise<T> {
  return als.run({ client: c, userId: USER, companyId: COMPANY, claims: {} } as never, fn);
}

async function inTx<T>(fn: () => Promise<T>): Promise<T> {
  const c = await pool.connect();
  await c.query('BEGIN');
  try {
    const out = await run(c, fn);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

async function makeTx(bankAccountId: string, amount: number, desc: string): Promise<string> {
  const rows = (await sql`
    INSERT INTO bank_transactions
      (company_id, bank_account_id, transaction_date, amount, description, status)
    VALUES (${COMPANY}::UUID, ${bankAccountId}::UUID, '2026-06-30', ${amount}, ${desc}, 'imported')
    RETURNING id`) as { id: string }[];
  return rows[0]!.id;
}

describeIfDb('K-069 reversing one transfer leg leaves the counterparty allocated', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 4 });
    await sql`
      INSERT INTO companies (id, name, registration_number, created_at)
      VALUES (${COMPANY}::UUID, ${'K069 ' + TAG}, ${TAG}, NOW())`;
    const acct = async (code: string, name: string) => ((await sql`
      INSERT INTO gl_accounts
        (company_id, account_code, account_name, account_type, account_subtype,
         normal_balance, is_active, is_system_account)
      VALUES (${COMPANY}::UUID, ${code}, ${name}, 'asset', 'bank', 'debit', true, true)
      RETURNING id`) as { id: string }[])[0]!.id;
    bankA = await acct('1100', 'K069 Bank A');
    bankB = await acct('1110', 'K069 Bank B');
  });

  afterAll(async () => {
    await sql`DELETE FROM bank_transactions WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_journal_lines WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_journal_entries WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM gl_account_balances WHERE gl_account_id IN (
      SELECT id FROM gl_accounts WHERE company_id = ${COMPANY}::UUID)`;
    await sql`DELETE FROM gl_accounts WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM fiscal_periods WHERE company_id = ${COMPANY}::UUID`;
    await sql`DELETE FROM companies WHERE id = ${COMPANY}::UUID`;
    await pool.end();
  }, 60000);

  it('returns the counterparty line to the feed when the transfer is reversed', async () => {
    const outLeg = await inTx(() => makeTx(bankA, -5000, `${TAG} out`));
    const inLeg = await inTx(() => makeTx(bankB, 5000, `${TAG} in`));

    await inTx(() => allocateTransaction(
      COMPANY, outLeg, bankB, USER, `${TAG} transfer`, 'transfer',
    ));

    // Precondition: the auto-link actually settled the opposite leg.
    const linked = (await sql`
      SELECT status, transfer_journal_entry_id FROM bank_transactions
      WHERE id = ${inLeg}::UUID`) as { status: string; transfer_journal_entry_id: string | null }[];
    expect(linked[0]!.status).toBe('allocated');
    expect(linked[0]!.transfer_journal_entry_id).not.toBeNull();

    await inTx(() => reverseReconciledTransaction(COMPANY, outLeg, USER));

    // THE CLAIM (1): the counterparty must come back to the feed with the
    // transfer link cleared, not stay allocated against a reversed journal.
    const after = (await sql`
      SELECT status, matched_journal_line_id, counterparty_account_id, transfer_journal_entry_id
      FROM bank_transactions WHERE id = ${inLeg}::UUID`) as {
        status: string; matched_journal_line_id: string | null;
        counterparty_account_id: string | null; transfer_journal_entry_id: string | null;
      }[];
    expect(after[0]!.status).toBe('imported');
    expect(after[0]!.transfer_journal_entry_id).toBeNull();
    expect(after[0]!.counterparty_account_id).toBeNull();

    // And the reversed leg itself must not keep its transfer link either.
    const reversed = (await sql`
      SELECT status, counterparty_account_id, transfer_journal_entry_id
      FROM bank_transactions WHERE id = ${outLeg}::UUID`) as {
        status: string; counterparty_account_id: string | null; transfer_journal_entry_id: string | null;
      }[];
    expect(reversed[0]!.status).toBe('imported');
    expect(reversed[0]!.transfer_journal_entry_id).toBeNull();
  }, 90000);

  it('lets the transfer be re-allocated after the reversal', async () => {
    const outLeg = await inTx(() => makeTx(bankA, -7000, `${TAG} out2`));
    await inTx(() => makeTx(bankB, 7000, `${TAG} in2`));

    await inTx(() => allocateTransaction(
      COMPANY, outLeg, bankB, USER, `${TAG} transfer2`, 'transfer',
    ));
    await inTx(() => reverseReconciledTransaction(COMPANY, outLeg, USER));

    // THE CLAIM (2): re-posting the same transfer must be possible. On
    // origin/master the stale transfer_journal_entry_id on the counterparty
    // trips the duplicate guard and the user can never re-allocate the line.
    await expect(inTx(() => allocateTransaction(
      COMPANY, outLeg, bankB, USER, `${TAG} transfer2 again`, 'transfer',
    ))).resolves.toBeDefined();
  }, 90000);

  // Adjacent case: the reversal nets the movement to zero on BOTH banks — the
  // original and its contra cancel per account, which is what makes the freed
  // lines safe to re-allocate.
  it('leaves both bank accounts net zero after the reversal', async () => {
    const outLeg = await inTx(() => makeTx(bankA, -1234.56, `${TAG} out3`));
    await inTx(() => makeTx(bankB, 1234.56, `${TAG} in3`));

    const { journalEntryId } = await inTx(() => allocateTransaction(
      COMPANY, outLeg, bankB, USER, `${TAG} transfer3`, 'transfer',
    ));
    await inTx(() => reverseReconciledTransaction(COMPANY, outLeg, USER));

    const net = (await sql`
      SELECT jl.gl_account_id AS acct,
             (COALESCE(SUM(jl.debit), 0) - COALESCE(SUM(jl.credit), 0))::float8 AS movement
      FROM gl_journal_lines jl JOIN gl_journal_entries e ON e.id = jl.journal_entry_id
      WHERE jl.company_id = ${COMPANY}::UUID
        AND (e.id = ${journalEntryId}::UUID OR e.reversal_of_id = ${journalEntryId}::UUID)
      GROUP BY jl.gl_account_id`) as { acct: string; movement: number }[];
    expect(net).toHaveLength(2);
    for (const row of net) expect(row.movement).toBeCloseTo(0, 2);
  }, 90000);

  // Adjacent case: another tenant's line carrying the SAME journal id must not
  // be reset. The unlink is scoped by company_id as well as by journal.
  it('never resets a line belonging to another tenant', async () => {
    const other = randomUUID();
    const outLeg = await inTx(() => makeTx(bankA, -321, `${TAG} out4`));
    await inTx(() => makeTx(bankB, 321, `${TAG} in4`));
    const { journalEntryId } = await inTx(() => allocateTransaction(
      COMPANY, outLeg, bankB, USER, `${TAG} transfer4`, 'transfer',
    ));

    const foreign = await inTx(async () => {
      await sql`
        INSERT INTO companies (id, name, registration_number, created_at)
        VALUES (${other}::UUID, ${'K069 other ' + TAG}, ${TAG + '-O'}, NOW())`;
      const acct = ((await sql`
        INSERT INTO gl_accounts
          (company_id, account_code, account_name, account_type, account_subtype,
           normal_balance, is_active, is_system_account)
        VALUES (${other}::UUID, '1100', 'K069 other bank', 'asset', 'bank', 'debit', true, true)
        RETURNING id`) as { id: string }[])[0]!.id;
      return ((await sql`
        INSERT INTO bank_transactions
          (company_id, bank_account_id, transaction_date, amount, description,
           status, allocation_type, counterparty_account_id, transfer_journal_entry_id)
        VALUES (${other}::UUID, ${acct}::UUID, '2026-06-30', 321, ${TAG + ' foreign'},
                'allocated', 'transfer', ${acct}::UUID, ${journalEntryId}::UUID)
        RETURNING id`) as { id: string }[])[0]!.id;
    });

    await inTx(() => reverseReconciledTransaction(COMPANY, outLeg, USER));

    const after = (await sql`
      SELECT status, transfer_journal_entry_id FROM bank_transactions
      WHERE id = ${foreign}::UUID`) as {
        status: string; transfer_journal_entry_id: string | null;
      }[];
    expect(after[0]!.status).toBe('allocated');
    expect(after[0]!.transfer_journal_entry_id).toBe(journalEntryId);

    await sql`DELETE FROM bank_transactions WHERE company_id = ${other}::UUID`;
    await sql`DELETE FROM gl_accounts WHERE company_id = ${other}::UUID`;
    await sql`DELETE FROM companies WHERE id = ${other}::UUID`;
  }, 90000);
});
