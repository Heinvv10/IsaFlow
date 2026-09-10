/**
 * THROWAWAY spike harness — never merge.
 *
 * M5: query counts per phase, and the per-call cost of assertEffectivePermission
 * under authMethod='job' — which reloads and decrypts the stored delegation on
 * every call (effectivePermissionQueries.ts:24-28).
 *
 * This uses the REAL path end to end: a real control_audit_job_intents row
 * sealed by protectChangeValues, a real lease taken by claimAuditJobForWorker,
 * a real job ControlTx from withControlJobRequest, and the real
 * assertEffectivePermission. Divergence: the intent kind is 'audit_snapshot'
 * (the plan's 'audit_check_run' kind does not exist until migration 676), and
 * the per-query counter wraps the PoolClient rather than instrumenting pg.
 */
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {als, type RequestContext} from '../../src/lib/als';
import {stats} from './stat';

const COMPANY = '11111111-1111-1111-1111-111111111111';
const PERSON = '22222222-0000-0000-0000-000000000001';

async function main() {
  process.env.DATABASE_URL = process.env.SPIKE_DATABASE_URL;
  const {protectChangeValues} = await import('../../src/modules/accounting/services/controls/changeProtection');
  const {parseAuditSnapshotRequest, auditRequestHash} = await (async () => ({
    parseAuditSnapshotRequest: (await import('../../src/modules/accounting/services/controls/auditJobContract')).parseAuditSnapshotRequest,
    auditRequestHash: (await import('../../src/modules/accounting/services/controls/auditJobProtection')).auditRequestHash,
  }))();
  const {claimAuditJobForWorker} = await import('../../src/modules/accounting/services/controls/auditJobLease');
  const {withControlJobRequest, requireControlTx} = await import('../../src/modules/accounting/services/controls/context');
  const {assertEffectivePermission} = await import('@/lib/auth/effectivePermissions');

  const pool = new pg.Pool({connectionString: process.env.SPIKE_DATABASE_URL, max: 2, ssl: {rejectUnauthorized: false}});
  const client = await pool.connect();

  // ── query counter ─────────────────────────────────────────────────────────
  let queries = 0;
  const phases: Record<string, number> = {};
  let phase = 'setup';
  const realQuery = client.query.bind(client);
  (client as unknown as {query: unknown}).query = ((...args: unknown[]) => {
    queries++; phases[phase] = (phases[phase] ?? 0) + 1;
    return (realQuery as (...a: unknown[]) => unknown)(...args);
  });

  const request = parseAuditSnapshotRequest({
    cutoff: '2026-12-31', sources: ['journals'], checks: ['journal_risk_checks'],
    idempotencyKey: `spike-${randomUUID()}`,
  });
  const jobId = randomUUID();
  const protectedRequest = protectChangeValues('audit_job', null, {
    companyId: COMPANY, jobId, kind: 'audit_snapshot', request,
    authority: {personId: PERSON, authMethod: 'cookie', connectionId: null, grantId: null,
      grantedScopes: null, actingFirmId: null},
    delegationExpiresAt: new Date(Date.now() + 86400000).toISOString(),
  }).protectedPayload;

  await client.query('BEGIN');
  await client.query(
    `INSERT INTO control_audit_job_intents(company_id,id,requester_person_id,kind,idempotency_key,request_hash,protected_request)
     VALUES($1::uuid,$2::uuid,$3,'audit_snapshot',$4,$5,$6::jsonb)`,
    [COMPANY, jobId, PERSON, request.idempotencyKey, auditRequestHash(request), JSON.stringify(protectedRequest)]);
  await client.query(`INSERT INTO control_audit_jobs(company_id,job_id) VALUES($1::uuid,$2::uuid)`, [COMPANY, jobId]);
  await client.query('COMMIT');

  const store: RequestContext = {client, userId: PERSON, companyId: COMPANY, claims: {sub: PERSON}};
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  await client.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({sub: PERSON})]);
  await client.query(`SELECT set_config('app.current_company_id',$1,true)`, [COMPANY]);

  phase = 'claim';
  const claimStart = process.hrtime.bigint();
  const lease = await claimAuditJobForWorker(store, jobId);
  const claimMs = Number(process.hrtime.bigint() - claimStart) / 1e6;
  if (!lease) throw new Error('claim failed');

  const out: Record<string, unknown> = {claimMs, claimQueries: phases.claim, leaseGeneration: lease.generation};

  await withControlJobRequest(store, lease, async () => {
    const ctx = requireControlTx();

    // Phase A: the bootstrap assertion the plan does once before the cursor.
    phase = 'assertOnce';
    const a = process.hrtime.bigint();
    await assertEffectivePermission(ctx, 'read:reports');
    out.firstAssertMs = Number(process.hrtime.bigint() - a) / 1e6;
    out.firstAssertQueries = phases.assertOnce;

    // Per-call cost under authMethod='job': delegation reload + decrypt + the
    // principal lock + the overrides read, on every single call.
    phase = 'assertRepeat';
    const samples: number[] = [];
    const N = Number(process.env.SPIKE_ASSERT_N ?? 500);
    for (let i = 0; i < N; i++) {
      const t = process.hrtime.bigint();
      await assertEffectivePermission(ctx, 'read:reports');
      samples.push(Number(process.hrtime.bigint() - t) / 1e6);
    }
    out.assertEffectivePermissionJobMs = stats(samples);
    out.queriesPerAssert = (phases.assertRepeat ?? 0) / N;
    out.assertCalls = N;
    phase = 'after';
  });

  await client.query('ROLLBACK');
  out.totalQueries = queries;
  out.queriesByPhase = phases;
  client.release(); await pool.end();
  process.stdout.write(JSON.stringify({M5: out}, null, 2) + '\n');
}
main().catch(e => { process.stderr.write(String((e as Error).stack) + '\n'); process.exit(1); });
