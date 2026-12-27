/**
 * The overall health status and the names of the failing checks, at every threshold edge: just
 * below, on and just above, for every check. Read through buildSystemHealth (the rows it reads are
 * faked; latency is the faked clock) so the numbers go through the same rounding as in production.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fx = vi.hoisted(() => ({ latencyMs: 0, dbDown: false, jobsFailed: 0, sent: 0, failed: 0, bounced: 0 }));

vi.mock('@/lib/neon', () => ({
  sql: async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('pg_database_size')) {
      vi.setSystemTime(Date.now() + fx.latencyMs);
      if (fx.dbDown) throw new Error('database down');
      return [{ size_mb: '1.00' }];
    }
    if (text.includes('background_jobs')) {
      return [{ pending: 0, running: 0, failed: fx.jobsFailed, oldest_pending_age_minutes: null,
        sent_24h: fx.sent, failed_24h: fx.failed, bounced_24h: fx.bounced, users_signed_in_24h: 0 }];
    }
    return [];
  },
}));
vi.mock('@/modules/admin/services/trialQueries', () => ({ getTrialStats: async () => ({ expiring_this_week: 0 }) }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { buildSystemHealth } from '@/modules/admin/services/systemHealthService';
import { failedChecks } from '@/modules/admin/services/healthAlertChecks';

beforeAll(() => { vi.useFakeTimers(); });
afterAll(() => { vi.useRealTimers(); });

type Input = Partial<typeof fx>;
const CALM = { latencyMs: 5, dbDown: false, jobsFailed: 0, sent: 0, failed: 0, bounced: 0 };
const critical = (name: string) => ({ name, status: 'critical' });
const degraded = (name: string) => ({ name, status: 'degraded' });
const DB = critical('database');
const SLOW = degraded('database_latency');
const JOBS = degraded('failed_jobs');
const MAIL = degraded('email_success_rate');
/** `permille` good mails of 1000 attempts: the rate is permille / 10 percent. */
const rate = (permille: number) => ({ sent: permille, failed: 1000 - permille });

describe('health status and failed check names', () => {
  it.each<[string, Input, string, object[]]>([
    ['all calm, no email sent', {}, 'healthy', []],
    ['database unreachable', { dbDown: true }, 'critical', [DB]],
    ['latency 1999 ms', { latencyMs: 1999 }, 'healthy', []],
    ['latency 2000 ms', { latencyMs: 2000 }, 'healthy', []],
    ['latency 2001 ms', { latencyMs: 2001 }, 'degraded', [SLOW]],
    ['9 failed jobs', { jobsFailed: 9 }, 'healthy', []],
    ['10 failed jobs', { jobsFailed: 10 }, 'healthy', []],
    ['11 failed jobs', { jobsFailed: 11 }, 'degraded', [JOBS]],
    ['49 failed jobs', { jobsFailed: 49 }, 'degraded', [JOBS]],
    ['50 failed jobs', { jobsFailed: 50 }, 'degraded', [JOBS]],
    ['51 failed jobs', { jobsFailed: 51 }, 'degraded', [JOBS]],
    ['rate 79.9%', rate(799), 'degraded', [MAIL]],
    ['rate 80%', rate(800), 'degraded', [MAIL]],
    ['rate 80.1%', rate(801), 'degraded', [MAIL]],
    ['rate 94.9%', rate(949), 'degraded', [MAIL]],
    ['rate 95%', rate(950), 'healthy', []],
    ['rate 95.1%', rate(951), 'healthy', []],
    ['rate 0%', rate(0), 'degraded', [MAIL]],
    ['bounces count against the rate', { sent: 949, bounced: 51 }, 'degraded', [MAIL]],
    ['two degraded checks', { latencyMs: 2001, jobsFailed: 11 }, 'degraded', [SLOW, JOBS]],
    ['everything at once: critical wins, names in order',
      { dbDown: true, latencyMs: 2001, jobsFailed: 51, ...rate(799) }, 'critical', [DB, SLOW, JOBS, MAIL]],
  ])('%s', async (_label, input, overall, checks) => {
    Object.assign(fx, CALM, input);
    const health = await buildSystemHealth();
    // The faked inputs arrived as the values under test.
    expect(health.db.latency_ms).toBe(fx.latencyMs);
    expect(health.job_queue.failed).toBe(fx.jobsFailed);
    const attempts = fx.sent + fx.failed + fx.bounced;
    expect(health.email.success_rate_percent).toBe(attempts === 0 ? null : fx.sent / 10);
    expect(health.overall_status).toBe(overall);
    expect(failedChecks(health)).toEqual(checks);
  });
});
