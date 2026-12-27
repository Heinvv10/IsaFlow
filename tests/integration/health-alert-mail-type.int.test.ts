// tests/integration/health-alert-mail-type.int.test.ts
//
// The health alert's own email_log rows are typed 'health_alert' and are in none of the health
// status's e-mail counts: a refused alert address must not keep the system 'degraded' by itself,
// and a delivered alert must not raise the rate. Real rows on a disposable database; only the
// SMTP transport is replaced and nothing leaves.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { assertDisposableDb, isDisposableDb } from '../helpers/assertDisposableDb';

const sendMail = vi.hoisted(() => vi.fn());
vi.mock('nodemailer', () => {
  const createTransport = () => ({ sendMail, close: () => undefined });
  return { createTransport, default: { createTransport } };
});

import { log } from '@/lib/logger';
import { checkAndAlert } from '@/modules/admin/services/healthAlertService';
import { buildSystemHealth } from '@/modules/admin/services/systemHealthService';

const KEYS = ['health_alert_last_status', 'health_alert_last_sent_at', 'health_alert_email',
  'health_alert_webhook_url', 'health_alerts_last_scheduled_run', 'health_alerts_last_delivered_at',
  'health_alerts_last_delivery_failed_at'];
const TO = 'health-mail-type@example.test';
const JOB = 'health-mail-type-test';
const describeIfDb = isDisposableDb(process.env.DATABASE_URL) ? describe : describe.skip;

describeIfDb('health status: the health alert\'s own mail is not counted', () => {
  let pool: Pool;
  let saved: Array<{ key: string; value: unknown }> = [];

  const addMail = (n: number, type: string, status: 'sent' | 'failed' | 'bounced') => pool.query(
    `INSERT INTO email_log (recipient_email, subject, email_type, status)
     SELECT 'customer@example.test', 'health-mail-type', $2, $3 FROM generate_series(1, $1::int)`, [n, type, status]);

  beforeAll(async () => {
    assertDisposableDb('it empties email_log and the failed jobs, and rewrites the health-alert settings');
    process.env.SMTP_HOST = 'smtp.test.local';
    process.env.SMTP_USER = 'health-mail-type';
    process.env.SMTP_PASS = 'health-mail-type';
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    saved = (await pool.query('SELECT key, value FROM admin_settings WHERE key = ANY($1)', [KEYS])).rows;
  });

  const clear = async () => {
    await pool.query('DELETE FROM email_log');
    await pool.query("DELETE FROM background_jobs WHERE status = 'failed'");
    await pool.query('DELETE FROM admin_settings WHERE key = ANY($1)', [KEYS]);
  };

  beforeEach(async () => {
    vi.restoreAllMocks();
    sendMail.mockReset();
    delete process.env.ADMIN_ALERT_WEBHOOK_URL;
    await clear();
    await pool.query(`INSERT INTO admin_settings (key, value) VALUES ('health_alert_email', to_jsonb($1::text))`, [TO]);
  });

  afterAll(async () => {
    await clear();
    for (const r of saved) {
      await pool.query('INSERT INTO admin_settings (key, value) VALUES ($1, $2)', [r.key, JSON.stringify(r.value)]);
    }
    await pool.end();
  });

  it('50 good mails, a refused alert address, the cause healed: healthy again, the failed alert rows still there', async () => {
    const errors = vi.spyOn(log, 'error');
    await addMail(50, 'invoice', 'sent');
    await pool.query(
      `INSERT INTO background_jobs (job_type, status) SELECT $1, 'failed' FROM generate_series(1, 11)`, [JOB]);
    sendMail.mockRejectedValue(new Error('550 alert address refused'));

    for (let pass = 0; pass < 5; pass += 1) {
      const health = await buildSystemHealth();
      expect(health.overall_status).toBe('degraded');
      await expect(checkAndAlert(health)).rejects.toThrow('reached no channel');
    }
    // No channel delivers and the problem lasts: the error comes on every pass.
    expect(errors.mock.calls.filter(([m]) => String(m).includes('reached no channel'))).toHaveLength(5);

    await pool.query('DELETE FROM background_jobs WHERE job_type = $1', [JOB]);
    const healed = await buildSystemHealth();

    expect((await pool.query(
      `SELECT email_type, status, count(*)::int AS n FROM email_log WHERE recipient_email = $1 GROUP BY 1, 2`, [TO])).rows)
      .toEqual([{ email_type: 'health_alert', status: 'failed', n: 5 }]);
    expect(healed.email).toEqual({ sent_24h: 50, failed_24h: 0, bounced_24h: 0, success_rate_percent: 100 });
    expect(healed.overall_status).toBe('healthy');
  });

  it('sent, failed and bounced alert rows are in none of the three counts; other mail is', async () => {
    await addMail(17, 'invoice', 'sent');
    await addMail(1, 'other', 'sent');
    await addMail(1, 'other', 'failed');
    await addMail(1, 'statement', 'bounced');
    await addMail(7, 'health_alert', 'sent');
    await addMail(5, 'health_alert', 'failed');
    await addMail(3, 'health_alert', 'bounced');

    const { email } = await buildSystemHealth();

    expect(email).toEqual({ sent_24h: 18, failed_24h: 1, bounced_24h: 1, success_rate_percent: 90 });
  });

  it('only alert rows in the last 24 hours: no e-mail attempted, not a 0% rate', async () => {
    await addMail(3, 'health_alert', 'failed');

    const health = await buildSystemHealth();

    expect(health.email.success_rate_percent).toBeNull();
    expect(health.overall_status).toBe('healthy');
  });
});
