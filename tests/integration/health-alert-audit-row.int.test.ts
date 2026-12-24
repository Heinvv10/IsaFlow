// tests/integration/health-alert-audit-row.int.test.ts
//
// The health alert's email_log audit row is written, sent and failed alike.
// email_log.sent_by REFERENCES users(id), so the alert must pass a null sender
// (a free-text label violates the foreign key and the row is lost). Real rows on a
// disposable database; only the SMTP transport is replaced and nothing leaves.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { assertDisposableDb, isDisposableDb } from '../helpers/assertDisposableDb';

const sendMail = vi.hoisted(() => vi.fn());
vi.mock('nodemailer', () => {
  const createTransport = () => ({ sendMail, close: () => undefined });
  return { createTransport, default: { createTransport } };
});

import { checkAndAlert } from '@/modules/admin/services/healthAlertService';

const KEYS = ['health_alert_last_status', 'health_alert_last_sent_at', 'health_alert_email',
  'health_alert_webhook_url', 'health_alerts_last_scheduled_run', 'health_alerts_last_delivered_at',
  'health_alerts_last_delivery_failed_at'];
const TO = 'health-audit-row@example.test';
const describeIfDb = isDisposableDb(process.env.DATABASE_URL) ? describe : describe.skip;

describeIfDb('health alert: email_log audit row', () => {
  let pool: Pool;
  let saved: Array<{ key: string; value: unknown }> = [];

  const snapshot = () => ({
    overall_status: 'critical', checked_at: new Date().toISOString(),
    db: { status: 'ok', latency_ms: 1, size_mb: 1 },
    job_queue: { pending: 0, running: 0, failed: 60, oldest_pending_age_minutes: null },
    email: { sent_24h: 0, failed_24h: 0, bounced_24h: 0, success_rate_percent: null },
    users_signed_in_24h: 0, trials: { expiring_in_7d: 0 }, recent_errors: [],
    scheduled_check: { last_run_at: null, last_delivery_failed: false },
  }) as never;
  const rows = async () => (await pool.query<{ email_type: string; status: string; sent_by: string | null; error_message: string | null }>(
    'SELECT email_type, status, sent_by, error_message FROM email_log WHERE recipient_email = $1', [TO])).rows;

  beforeAll(async () => {
    assertDisposableDb('it writes email_log and rewrites the platform health-alert settings');
    process.env.SMTP_HOST = 'smtp.test.local';
    process.env.SMTP_USER = 'health-audit-row';
    process.env.SMTP_PASS = 'health-audit-row';
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    saved = (await pool.query('SELECT key, value FROM admin_settings WHERE key = ANY($1)', [KEYS])).rows;
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    delete process.env.ADMIN_ALERT_WEBHOOK_URL;
    await pool.query('DELETE FROM email_log WHERE recipient_email = $1', [TO]);
    await pool.query('DELETE FROM admin_settings WHERE key = ANY($1)', [KEYS]);
    await pool.query(`INSERT INTO admin_settings (key, value) VALUES ('health_alert_email', to_jsonb($1::text))`, [TO]);
  });

  afterAll(async () => {
    await pool.query('DELETE FROM email_log WHERE recipient_email = $1', [TO]);
    await pool.query('DELETE FROM admin_settings WHERE key = ANY($1)', [KEYS]);
    for (const r of saved) {
      await pool.query('INSERT INTO admin_settings (key, value) VALUES ($1, $2)', [r.key, JSON.stringify(r.value)]);
    }
    await pool.end();
  });

  it('a sent alert writes a sent row with no sender', async () => {
    sendMail.mockResolvedValue({ messageId: 'm1' });
    await checkAndAlert(snapshot());
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(await rows()).toEqual([{ email_type: 'health_alert', status: 'sent', sent_by: null, error_message: null }]);
  });

  it('a failed alert writes a failed row with no sender', async () => {
    sendMail.mockRejectedValue(new Error('smtp refused'));
    await expect(checkAndAlert(snapshot())).rejects.toThrow('reached no channel');
    expect(await rows()).toEqual([{ email_type: 'health_alert', status: 'failed', sent_by: null, error_message: 'smtp refused' }]);
  });
});
