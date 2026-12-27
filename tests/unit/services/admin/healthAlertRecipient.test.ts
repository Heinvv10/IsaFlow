/**
 * checkAndAlert recipient handling and alert logging: the recipient is the health_alert_email
 * setting, else ADMIN_ALERT_EMAIL, else none (no built-in address: no email attempt, one error
 * logged, a webhook may still deliver); the alert is sent with no email_log sender (sent_by is a
 * users(id) foreign key); the log names the non-healthy checks, names and statuses only.
 * No email or webhook leaves this test.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fx = vi.hoisted(() => ({ settings: {} as Record<string, string> }));
const CLAIM = vi.hoisted(() => ({ status: 'critical', claimedAt: '2026-11-15T10:00:00.000Z', previous: { status: null, sentAt: null } }));
const state = vi.hoisted(() => ({
  claimAlert: vi.fn(async () => CLAIM as unknown),
  releaseClaim: vi.fn(async () => true),
  markHealthy: vi.fn(async () => undefined),
  recordDeliveryOutcome: vi.fn(async () => undefined),
  settingText: (raw: unknown) => (raw == null ? null : String(raw)),
}));
const sendEmail = vi.hoisted(() => vi.fn(async () => ({ success: true }) as { success: boolean; error?: string }));
const safeFetch = vi.hoisted(() => vi.fn(async () => ({ ok: true, status: 200 })));
const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));

vi.mock('@/modules/admin/services/healthAlertState', () => state);
vi.mock('@/modules/accounting/services/core/emailService', () => ({ sendEmail }));
vi.mock('@/lib/safeFetch', () => ({ safeFetch }));
vi.mock('@/lib/logger', () => ({ log: logger }));
vi.mock('@/lib/neon', () => ({
  sql: async (_s: TemplateStringsArray, ...values: unknown[]) => {
    const v = fx.settings[String(values[0])];
    return v === undefined ? [] : [{ value: v }];
  },
}));

import { checkAndAlert } from '@/modules/admin/services/healthAlertService';

const HEALTH = {
  overall_status: 'critical', checked_at: '2026-11-15T10:00:00.000Z',
  db: { status: 'error', latency_ms: 3500, size_mb: 1 },
  job_queue: { pending: 0, running: 0, failed: 61, oldest_pending_age_minutes: null },
  email: { sent_24h: 0, failed_24h: 0, bounced_24h: 0, success_rate_percent: 70 },
  users_signed_in_24h: 0, trials: { expiring_in_7d: 0 }, recent_errors: [], scheduled_check: { last_run_at: null, last_delivery_failed: false },
};
const run = (h: object = HEALTH) => checkAndAlert(h as never);
const errorMessages = () => logger.error.mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  vi.clearAllMocks();
  fx.settings = {};
  delete process.env.ADMIN_ALERT_EMAIL;
  delete process.env.ADMIN_ALERT_WEBHOOK_URL;
});

describe('recipient', () => {
  it('uses the health_alert_email setting, and logs the mail as health_alert with no email_log sender', async () => {
    fx.settings = { health_alert_email: 'ops@example.test' };
    process.env.ADMIN_ALERT_EMAIL = 'env@example.test';
    await run();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const arg = sendEmail.mock.calls[0]![0] as { to: string; _log: { sentBy: unknown; emailType: unknown } };
    expect(arg.to).toBe('ops@example.test');
    expect(arg._log.sentBy).toBeNull();
    expect(arg._log.emailType).toBe('health_alert');
  });

  it('falls back to ADMIN_ALERT_EMAIL when the setting is absent', async () => {
    process.env.ADMIN_ALERT_EMAIL = 'env@example.test';
    await run();
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'env@example.test' }));
  });

  it('trims ADMIN_ALERT_EMAIL', async () => {
    process.env.ADMIN_ALERT_EMAIL = '  env@example.test \n';
    await run();
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'env@example.test' }));
  });

  it('a blank ADMIN_ALERT_EMAIL counts as none', async () => {
    process.env.ADMIN_ALERT_EMAIL = '   ';
    await expect(run()).rejects.toThrow('no recipient configured');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('none configured: no email attempt, one "no recipient configured" error, claim released, throws', async () => {
    await expect(run()).rejects.toThrow('no recipient configured');
    expect(sendEmail).not.toHaveBeenCalled();
    expect(errorMessages().filter((m) => m.includes('no recipient configured'))).toHaveLength(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('reached no channel'),
      expect.objectContaining({ reason: 'no recipient configured', claimReleased: true }),
      'healthAlertService',
    );
    expect(state.releaseClaim).toHaveBeenCalledWith(CLAIM);
    expect(state.recordDeliveryOutcome).toHaveBeenCalledWith(false);
  });

  it('a blank setting counts as none', async () => {
    fx.settings = { health_alert_email: '   ' };
    await expect(run()).rejects.toThrow('reached no channel');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('webhook only: delivers, counts as a channel, notes the missing recipient at info and logs no error', async () => {
    fx.settings = { health_alert_webhook_url: 'https://hooks.example.test/x' };
    await expect(run()).resolves.toBeUndefined();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(safeFetch).toHaveBeenCalledTimes(1);
    expect(state.releaseClaim).not.toHaveBeenCalled();
    expect(state.recordDeliveryOutcome).toHaveBeenCalledWith(true);
    expect(logger.info).toHaveBeenCalledWith(
      'Health alert: no recipient configured', { status: 'critical' }, 'healthAlertService');
    expect(errorMessages()).toEqual([]);
  });

  it('webhook only and the webhook fails: the errors come on every pass', async () => {
    fx.settings = { health_alert_webhook_url: 'https://hooks.example.test/x' };
    safeFetch.mockResolvedValue({ ok: false, status: 500 });
    await expect(run()).rejects.toThrow('no recipient configured');
    await expect(run()).rejects.toThrow('no recipient configured');
    safeFetch.mockResolvedValue({ ok: true, status: 200 });
    expect(errorMessages().filter((m) => m === 'Health alert: no recipient configured')).toHaveLength(2);
    expect(errorMessages().filter((m) => m.includes('reached no channel'))).toHaveLength(2);
    expect(logger.info).not.toHaveBeenCalledWith(
      'Health alert: no recipient configured', expect.anything(), expect.anything());
  });

  it('a recipient that is configured is never reported as missing', async () => {
    fx.settings = { health_alert_email: 'ops@example.test' };
    await run();
    const all = [...logger.info.mock.calls, ...logger.error.mock.calls].map((c) => String(c[0]));
    expect(all).not.toContain('Health alert: no recipient configured');
  });
});

describe('failed check names in the log', () => {
  it('names the non-healthy checks with their statuses when the alert fires, and no values', async () => {
    fx.settings = { health_alert_email: 'ops@example.test' };
    await run();
    const call = logger.warn.mock.calls.find((c) => c[0] === 'Health alert raised')!;
    const data = call[1] as { failedChecks: unknown[] };
    expect(data.failedChecks).toEqual([
      { name: 'database', status: 'critical' },
      { name: 'database_latency', status: 'degraded' },
      { name: 'failed_jobs', status: 'degraded' },
      { name: 'email_success_rate', status: 'degraded' },
    ]);
    expect(JSON.stringify(call)).not.toMatch(/3500|61|70/);
  });

  it('includes them in the "reached no channel" error', async () => {
    fx.settings = { health_alert_email: 'ops@example.test' };
    sendEmail.mockResolvedValueOnce({ success: false, error: 'SMTP 550' });
    await expect(run()).rejects.toThrow('reached no channel');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('reached no channel'),
      expect.objectContaining({ failedChecks: expect.arrayContaining([{ name: 'database', status: 'critical' }]) }),
      'healthAlertService',
    );
  });

  it('a degraded snapshot lists only the checks past their thresholds', async () => {
    fx.settings = { health_alert_email: 'ops@example.test' };
    await run({
      ...HEALTH, overall_status: 'degraded', db: { status: 'ok', latency_ms: 10, size_mb: 1 },
      job_queue: { ...HEALTH.job_queue, failed: 11 }, email: { ...HEALTH.email, success_rate_percent: null },
    });
    const call = logger.warn.mock.calls.find((c) => c[0] === 'Health alert raised')!;
    expect((call[1] as { failedChecks: unknown[] }).failedChecks).toEqual([{ name: 'failed_jobs', status: 'degraded' }]);
  });
});
