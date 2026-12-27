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
const { claimChargeAttempt, settleSubscriptionCharge, voidChargesForCancellingSubscriptions } = await import(
  '@/modules/billing/services/subscriptionPeriod');
const { voidOpenChargesForSubscription } = await import('@/modules/admin/services/subscriptionChargeVoid');
const { cancelSubscription, updateSubscription } = await import('@/modules/admin/services/subscriptionLifecycle');
const { deleteCompany, restoreCompany } = await import('@/modules/admin/services/companyLifecycleService');
const { handleChargeFailed } = await import('@/modules/billing/services/paystackFailureHandlers');
const { PaystackRefusal } = await import('@/modules/billing/services/paystackRefusal');
const { log } = await import('@/lib/logger');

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
  await pool.query("UPDATE companies SET status = 'active', suspended_at = NULL WHERE id = ANY($1::uuid[])", [companies]);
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

const company = companies[0]!;
const subscription = subscriptions[0]!;

/** A charge for a period the subscription has not been granted, `daysAhead` from today. */
async function insertCharge(status: string, attempts: number, daysAhead = 1, reference = `iso_${crypto.randomUUID()}`) {
  const { rows } = await pool.query(
    `INSERT INTO subscription_charges(company_id,subscription_id,mandate_id,period_start,period_end,amount_cents,currency,
       gateway,external_reference,paystack_reference,status,attempt_count,last_attempt_at)
     SELECT $1,$2,m.id,current_date + $3::int,current_date + $3::int + 30,1000,'ZAR','paystack',$4,$4,$5,$6,
            now() - interval '2 days'
     FROM subscription_mandates m WHERE m.company_id = $1 LIMIT 1
     RETURNING id`, [company, subscription, daysAhead, reference, status, attempts]);
  return rows[0].id as string;
}
const charge = async (id: string) => (await pool.query(
  'SELECT status, attempt_count, paystack_reference FROM subscription_charges WHERE id = $1', [id])).rows[0] as
  { status: string; attempt_count: number; paystack_reference: string };
const subscriptionRow = async () => (await pool.query(
  "SELECT status, current_period_end < now() - interval '30 days' AS old FROM subscriptions WHERE id = $1",
  [subscription])).rows[0] as { status: string; old: boolean };

describe('a cancel or delete never voids a debit with no recorded answer', () => {
  it.each([
    ['the cron, for a cancellation at period end', async () => {
      await pool.query('UPDATE subscriptions SET cancel_at_period_end = true WHERE id = $1', [subscription]);
      await voidChargesForCancellingSubscriptions();
    }],
    ['an admin cancel', async () => { await voidOpenChargesForSubscription(subscription); }],
    ['a company delete', async () => { expect(await deleteCompany(company)).toBe(true); }],
    ['a company restore', async () => {
      await pool.query("UPDATE companies SET status = 'deleted' WHERE id = $1", [company]);
      expect(await restoreCompany(company)).toBe(true);
    }],
  ])('%s voids the never-sent and failed charges only', async (_what, act) => {
    const inDoubt = await insertCharge('queued', 1, 1);
    const neverSent = await insertCharge('queued', 0, 40);
    const failed = await insertCharge('failed', 1, 80);
    await act();
    expect((await charge(inDoubt)).status).toBe('queued');
    expect((await charge(neverSent)).status).toBe('cancelled');
    expect((await charge(failed)).status).toBe('cancelled');
  });

  it.each([
    ['reactivating', async () => {
      await pool.query("UPDATE subscriptions SET status = 'cancelled' WHERE id = $1", [subscription]);
      await updateSubscription(subscription, { status: 'active' });
    }],
    ['restoring the company', async () => {
      await pool.query("UPDATE companies SET status = 'deleted' WHERE id = $1", [company]);
      await restoreCompany(company);
    }],
  ])('%s does not restart the period while one is unanswered', async (_what, act) => {
    await pool.query(`UPDATE subscriptions SET current_period_start = now() - interval '120 days',
      current_period_end = now() - interval '90 days' WHERE id = $1`, [subscription]);
    await insertCharge('queued', 1);
    await act();
    expect((await subscriptionRow()).old).toBe(true);
  });
});

describe('a cancel that lands during the debit', () => {
  const cancelDuringDebit = (answer: () => Promise<unknown>) => {
    chargeAuthorization.mockReset().mockImplementation(async (i: { reference: string; metadata: { company_id: string } }) => {
      if (i.metadata.company_id !== company) return { status: 'success', reference: i.reference };
      await cancelSubscription(subscription, false);
      return answer();
    });
  };

  it('money taken: the answer is recorded and the refund case is logged', async () => {
    const warn = vi.spyOn(log, 'warn');
    const id = await insertCharge('queued', 0);
    cancelDuringDebit(async () => ({ status: 'success', reference: `iso_${crypto.randomUUID()}` }));
    const ran = await runQueuedCharges();
    expect(ran.refundNeeded).toBeGreaterThanOrEqual(1);
    expect((await charge(id)).status).toBe('settled');
    expect(warn.mock.calls.some((c) => String(c[0]).includes('refund needed') && (c[1] as { chargeId: string }).chargeId === id))
      .toBe(true);
    warn.mockRestore();
  });

  it('refused: nothing was taken, so the charge ends cancelled rather than failed', async () => {
    const id = await insertCharge('queued', 0);
    cancelDuringDebit(async () => { throw new PaystackRefusal('declined', 400); });
    await runQueuedCharges();
    expect((await charge(id)).status).toBe('cancelled');
  });

  it('a settlement that arrives after the cancel is logged as a refund case', async () => {
    const warn = vi.spyOn(log, 'warn');
    const id = await insertCharge('submitted', 1);
    await pool.query("UPDATE subscriptions SET status = 'cancelled' WHERE id = $1", [subscription]);
    await settleSubscriptionCharge(id, company);
    expect((await charge(id)).status).toBe('settled');
    expect(warn.mock.calls.some((c) => String(c[0]).includes('refund needed') && (c[1] as { chargeId: string }).chargeId === id))
      .toBe(true);
    warn.mockRestore();
  });
});

describe('retries and verification on real rows', () => {
  it('a definite "not found" fails the charge, spends the last attempt and makes the subscription past_due', async () => {
    const id = await insertCharge('submitted', 3);
    verifyTransaction.mockRejectedValue(new PaystackRefusal('not found', 400, 'transaction_not_found'));
    await resolveStaleSubmittedCharges();
    expect((await charge(id)).status).toBe('failed');
    expect((await subscriptionRow()).status).toBe('past_due');
  });

  it('a retry claim writes the fresh reference', async () => {
    const id = await insertCharge('failed', 1, 1, 'iso_first_reference');
    expect(await claimChargeAttempt(id, company, 'failed', 1, 'iso_first_reference_r2')).toBe(2);
    expect((await charge(id)).paystack_reference).toBe('iso_first_reference_r2');
  });

  it('a failure webhook for a superseded reference leaves the retry alone', async () => {
    const old = `iso_old_${crypto.randomUUID()}`;
    const current = `iso_new_${crypto.randomUUID()}`;
    const id = await insertCharge('queued', 2, 1, current);
    for (const reference of [old, current]) {
      await pool.query(
        `INSERT INTO paystack_payment_requests(company_id,purpose,subscription_charge_id,paystack_reference,amount_cents,currency,status)
         VALUES($1,'subscription_charge',$2,$3,1000,'ZAR','pending')`, [company, id, reference]);
    }
    const metadata = { company_id: company, subscription_charge_id: id };
    await handleChargeFailed(old, 'declined', metadata);
    expect((await charge(id)).status).toBe('queued');
    await handleChargeFailed(current, 'declined', metadata);
    expect((await charge(id)).status).toBe('failed');
  });
});
