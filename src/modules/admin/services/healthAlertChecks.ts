/**
 * The health checks and their thresholds, in this one place: the overall status of a
 * snapshot (systemHealthService.ts) and the failing checks named in the alert log both
 * follow this list. Names and statuses only, never values or details.
 */

import type { SystemHealthResponse } from './systemHealthService';

export interface FailedCheck {
  name: 'database' | 'database_latency' | 'failed_jobs' | 'email_success_rate';
  status: 'critical' | 'degraded';
}

export function failedChecks(health: Pick<SystemHealthResponse, 'db' | 'job_queue' | 'email'>): FailedCheck[] {
  const out: FailedCheck[] = [];
  if (health.db.status === 'error') out.push({ name: 'database', status: 'critical' });
  if (health.db.latency_ms > 2000) out.push({ name: 'database_latency', status: 'degraded' });
  if (health.job_queue.failed > 10) out.push({ name: 'failed_jobs', status: 'degraded' });
  const rate = health.email.success_rate_percent ?? 100; // nothing attempted: nothing failed
  if (rate < 95) out.push({ name: 'email_success_rate', status: 'degraded' });
  return out;
}
