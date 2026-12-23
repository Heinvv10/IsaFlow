/**
 * The charge run on real Postgres: one subscription's error (a trigger refusing its insert) leaves the
 * others charged exactly once, and the SQL that keeps an unanswered debit from being sent again holds: a
 * claimed charge is 'queued' with its attempt spent, is not selected, and after the stale window is moved
 * to 'submitted' for Paystack to answer. Paystack is mocked; no network call is made.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { acquireCronLock, releaseCronLock } from './subscription-cron.lock';

assertDisposable();

const chargeAuthorization = vi.fn();
const verifyTransaction = vi.fn();
vi.mock('@/modules/billing/services/paystackClient', () => ({
  chargeAuthorization: (...args: unknown[]) => chargeAuthorization(...args),
  verifyTransaction: (...args: unknown[]) => verifyTransaction(...args),
}));

const { generateDueCharges, runQueuedCharges } = await import('@/modules/billing/services/subscriptionBillingService');
const { resolveStaleSubmittedCharges } = await import('@/modules/billing/services/subscriptionChargeVerify');
const { claimChargeAttempt } = await import('@/modules/billing/services/subscriptionPeriod');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const planId = crypto.randomUUID();
const userId = crypto.randomUUID();
const companies = [0, 1, 2].map(() => crypto.randomUUID());
const subscriptions = [0, 1, 2].map(() => crypto.randomUUID());
const broken = companies[1]!;
const trigger = `zz_run_isolation_${planId.slice(0, 8)}`;

let cronLock: PoolClient;

beforeAll(async () => {
  cronLock = await acquireCronLock(pool);
  await pool.query("INSERT INTO users(id,email,role,is_active,account_type) VALUES($1,$2,'admin',true,'direct')",
    [userId, `${userId}@isolation.test.local`]);
  await pool.query('INSERT INTO plans(id,code,name,monthly_price_cents,annual_price_cents) VALUES($1,$2,$3,1000,10000)',
    [planId, `isolation-${planId.slice(0, 8)}`, 'Isolation plan']);
  for (const company of companies) {
    await pool.query('INSERT INTO companies(id,name) VALUES($1,$2)', [company, 'Isolation fixture']);
    await pool.query(
      `INSERT INTO subscription_mandates(company_id,max_amount_cents,authorised_by,status,gateway,
         paystack_authorization_code,paystack_customer_code,authorised_at)
       VALUES($1,100000,$2,'active','paystack','AUTH_iso','CUS_iso',now())`, [company, userId]);
  }
  await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.company_id = '${broken}'::uuid THEN RAISE unique_violation; END IF;
      RETURN NEW;
    END $$`);
  await pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON subscription_charges
    FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
}, 60000);

beforeEach(async () => {
  chargeAuthorization.mockReset().mockImplementation(async (i: { reference: string }) => ({ status: 'success', reference: i.reference }));
  verifyTransaction.mockReset().mockResolvedValue({ status: 'pending' });
  await pool.query('DELETE FROM paystack_payment_requests WHERE company_id = ANY($1::uuid[])', [companies]);
  await pool.query('DELETE FROM subscription_charges WHERE company_id = ANY($1::uuid[])', [companies]);
  await pool.query('DELETE FROM subscriptions WHERE company_id = ANY($1::uuid[])', [companies]);
  for (const [n, company] of companies.entries()) {
    await pool.query(
      `INSERT INTO subscriptions(id,company_id,plan_id,status,billing_cycle,current_period_start,current_period_end,
         cancel_at_period_end,discount_percent)
       VALUES($1,$2,$3,'active','monthly',now() - interval '1 month',now() - interval '1 hour',false,0)`,
      [subscriptions[n], company, planId]);
  }
});

afterAll(async () => {
  await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON subscription_charges`);
  await pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`);
  await pool.query('DELETE FROM paystack_payment_requests WHERE company_id = ANY($1::uuid[])', [companies]);
  await pool.query('DELETE FROM subscription_charges WHERE company_id = ANY($1::uuid[])', [companies]);
  await pool.query('DELETE FROM subscriptions WHERE company_id = ANY($1::uuid[])', [companies]);
  await releaseCronLock(cronLock);
  await pool.end();
});

/** This suite's companies charged so far, one entry per Paystack call. */
const debited = () => chargeAuthorization.mock.calls
  .map((c) => (c[0] as { metadata: { company_id: string } }).metadata.company_id)
  .filter((id) => companies.includes(id))
  .sort();
const chargesOf = async (company: string) => (await pool.query(
  'SELECT id, status, attempt_count FROM subscription_charges WHERE company_id = $1', [company])).rows as
  Array<{ id: string; status: string; attempt_count: number }>;

describe('one subscription fails on its own', () => {
  it('the other two are charged exactly once, on this run and the next', async () => {
    const first = await generateDueCharges();
    expect(first.failures).toContainEqual({ subscriptionId: subscriptions[1], stage: 'queue', code: '23505' });
    await runQueuedCharges();
    expect(debited()).toEqual([companies[0], companies[2]].sort());

    await generateDueCharges();
    await runQueuedCharges();
    expect(debited()).toEqual([companies[0], companies[2]].sort());
    expect(await chargesOf(broken)).toEqual([]);
  });
});

describe('an unanswered debit is not sent again', () => {
  it('a claimed retry is queued with its attempt spent, skipped by the run, then asked of Paystack', async () => {
    await generateDueCharges();
    const [charge] = await chargesOf(companies[0]!);
    await pool.query(
      "UPDATE subscription_charges SET status='failed', attempt_count=1, last_attempt_at=now() - interval '2 days' WHERE id=$1",
      [charge!.id]);

    expect(await claimChargeAttempt(charge!.id, companies[0]!, 'failed', 1)).toBe(2);
    expect(await chargesOf(companies[0]!)).toEqual([{ id: charge!.id, status: 'queued', attempt_count: 2 }]);
    await runQueuedCharges();
    expect(debited()).not.toContain(companies[0]);

    // Within the stale window it is left alone; after it, it is Paystack's question.
    await resolveStaleSubmittedCharges();
    expect((await chargesOf(companies[0]!))[0]!.status).toBe('queued');
    await resolveStaleSubmittedCharges(new Date(Date.now() + 2 * 86_400_000));
    expect((await chargesOf(companies[0]!))[0]!.status).toBe('submitted');
    await runQueuedCharges();
    expect(debited()).not.toContain(companies[0]);
  });

  it('a debit with no answer is left submitted', async () => {
    await generateDueCharges();
    chargeAuthorization.mockReset().mockRejectedValue(new TypeError('fetch failed'));
    const ran = await runQueuedCharges();
    expect(ran.unknown).toBeGreaterThanOrEqual(2);
    for (const company of [companies[0]!, companies[2]!]) {
      expect((await chargesOf(company))[0]).toMatchObject({ status: 'submitted', attempt_count: 1 });
    }
  });
});
