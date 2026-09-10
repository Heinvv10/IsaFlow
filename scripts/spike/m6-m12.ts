/**
 * THROWAWAY spike harness — never merge.
 *
 * M6  batched sealed inserts of 100k findings: wall, WAL bytes, RLS WITH CHECK cost
 * M10 envelope re-read of 100k sealed findings: wall, RSS
 * M11 restart cost: kill at 25/50/75 % of the stream; reclaim and completion time
 * M12 lease boundary: duration versus expiry, and the final UPDATE landing after it
 *
 * Process-kill note: this harness does NOT run under the systemd unit template.
 * `auditJobProcessProtocol.ts` hardcodes RuntimeMaxSec=65s with
 * AUDIT_PROCESS_LIMITS.maxRuntimeMs=65000, which would kill a 100k phase at 65
 * seconds and turn M11/M12 into a measurement of that timer. M11 kills the
 * worker with SIGKILL directly instead, so the number is the reclaim cost.
 */
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {stats, loadavg} from './stat';
import {sealCheckItem, verifyCheckItem, findingKey, type SealedCheckItem} from './checkFindingSeal';

const URL = process.env.SPIKE_DATABASE_URL!;
const COMPANY = '11111111-1111-1111-1111-111111111111';
const PERSON = '22222222-0000-0000-0000-000000000001';
const N_FINDINGS = Number(process.env.SPIKE_FINDINGS ?? 100000);
const BATCH = Number(process.env.SPIKE_BATCH ?? 1000);

const conn = () => new pg.Client({connectionString: URL});

/** A finding shaped like journalRiskChecks.ts:18-21 builds them. */
function makeFinding(i: number) {
  return {
    checkId: 'journal_risk_checks',
    kind: i % 3 === 0 ? 'outside_business_hours' : i % 3 === 1 ? 'weekend_actual_time' : 'possible_threshold_split',
    severity: 'medium', classification: 'candidate',
    message: `Journal ${i} recorded outside business hours`,
    entities: [{entityType: 'journal_entry', entityId: `66666666-0000-0000-0000-${String(i).padStart(12, '0')}`}],
    evidence: {accountingDate: '2025-06-01', actualAt: '2025-06-01T21:14:00.000Z', actualBasis: 'posted_at',
      currency: 'ZAR', personId: PERSON, lineCount: 6, changeCount: 10},
  };
}

/** Create a running job with a live lease so the RLS WITH CHECK can pass. */
async function newRunningJob(c: pg.Client, leaseSeconds = 600) {
  const jobId = randomUUID(), leaseId = randomUUID();
  await c.query(`INSERT INTO control_audit_job_intents(company_id,id,requester_person_id,kind,idempotency_key,request_hash,protected_request)
    VALUES($1::uuid,$2::uuid,$3,'audit_snapshot',$4,repeat('0',64),'{}'::jsonb)`,
    [COMPANY, jobId, PERSON, `spike-${jobId}`]);
  await c.query(`INSERT INTO control_audit_jobs(company_id,job_id,state,generation,lease_id,lease_expires_at,attempts,started_at)
    VALUES($1::uuid,$2::uuid,'running',1,$3::uuid,clock_timestamp()+($4||' seconds')::interval,1,clock_timestamp())`,
    [COMPANY, jobId, leaseId, String(leaseSeconds)]);
  return {jobId, leaseId};
}

async function insertBatches(c: pg.Client, jobId: string, leaseId: string, sealed: SealedCheckItem[],
  keys: string[], asAppUser: boolean, from = 0, onProgress?: (n: number) => Promise<void>) {
  const batchMs: number[] = [];
  for (let i = from; i < sealed.length; i += BATCH) {
    const slice = sealed.slice(i, i + BATCH);
    const t = process.hrtime.bigint();
    await c.query(
      `INSERT INTO control_audit_check_findings(company_id,job_id,generation,ordinal,finding_key,protected_item)
       SELECT $1::uuid,$2::uuid,1,o,k,p::jsonb
       FROM unnest($3::int[],$4::text[],$5::text[]) AS t(o,k,p)`,
      [COMPANY, jobId, slice.map((_, k) => i + k), keys.slice(i, i + BATCH), slice.map(s => JSON.stringify(s))]);
    batchMs.push(Number(process.hrtime.bigint() - t) / 1e6);
    if (onProgress) await onProgress(i + slice.length);
  }
  void asAppUser; void leaseId;
  return batchMs;
}

async function m6() {
  const out: Record<string, unknown> = {loadAtStart: loadavg(), findings: N_FINDINGS, batchSize: BATCH};

  // ── seal 100k findings (CPU, outside the transaction) ─────────────────────
  const sealStart = process.hrtime.bigint();
  const sealed: SealedCheckItem[] = [], keys: string[] = [];
  for (let i = 0; i < N_FINDINGS; i++) {
    const f = makeFinding(i);
    sealed.push(sealCheckItem(f));
    keys.push(findingKey(COMPANY, f.checkId, f.kind, f.entities[0]!.entityId));
  }
  out.sealMs = Number(process.hrtime.bigint() - sealStart) / 1e6;
  out.sealedBytesTotal = sealed.reduce((a, s) => a + Buffer.byteLength(JSON.stringify(s)), 0);
  out.sealedBytesPerFinding = (out.sealedBytesTotal as number) / N_FINDINGS;

  for (const asAppUser of [false, true]) {
    const c = conn(); await c.connect();
    await c.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({sub: PERSON})]);
    const {jobId, leaseId} = await newRunningJob(c);
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await c.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({sub: PERSON})]);
    await c.query(`SELECT set_config('app.current_company_id',$1,true)`, [COMPANY]);
    if (asAppUser) await c.query('SET LOCAL ROLE app_user');
    const lsn0 = (await c.query(`SELECT pg_current_wal_insert_lsn() AS l`)).rows[0].l;
    const t = process.hrtime.bigint();
    const batchMs = await insertBatches(c, jobId, leaseId, sealed, keys, asAppUser);
    const wallMs = Number(process.hrtime.bigint() - t) / 1e6;
    if (asAppUser) await c.query('RESET ROLE');
    const lsn1 = (await c.query(`SELECT pg_current_wal_insert_lsn() AS l`)).rows[0].l;
    const walBytes = (await c.query(`SELECT pg_wal_lsn_diff($1::pg_lsn,$2::pg_lsn)::bigint AS b`, [lsn1, lsn0])).rows[0].b;
    await c.query('COMMIT');
    const tableBytes = (await c.query(`SELECT pg_total_relation_size('control_audit_check_findings') AS b`)).rows[0].b;
    out[asAppUser ? 'asAppUserWithRls' : 'asOwnerRlsBypassed'] = {
      wallMs, walBytes: Number(walBytes), batchMs: stats(batchMs),
      rowsPerSecond: N_FINDINGS / (wallMs / 1000), tableBytesAfter: Number(tableBytes),
    };
    // Leave the app_user rows in place for M10; clear the owner run.
    if (!asAppUser) await c.query(`DELETE FROM control_audit_check_findings WHERE job_id=$1::uuid`, [jobId]);
    else out.m10JobId = jobId;
    await c.end();
  }
  const withRls = out.asAppUserWithRls as {wallMs: number};
  const noRls = out.asOwnerRlsBypassed as {wallMs: number};
  out.rlsWithCheckOverheadMs = withRls.wallMs - noRls.wallMs;
  out.rlsWithCheckOverheadPerRowMs = (withRls.wallMs - noRls.wallMs) / N_FINDINGS;
  out.loadAtEnd = loadavg();
  return out;
}

/** M10: page every sealed finding back and verify each envelope. */
async function m10(jobId: string) {
  const c = conn(); await c.connect();
  const rss0 = process.memoryUsage().rss;
  const pageMs: number[] = []; const verifyMs: number[] = [];
  let ordinal = -1, rows = 0, peakRss = rss0;
  const t = process.hrtime.bigint();
  for (;;) {
    const p = process.hrtime.bigint();
    const page = await c.query(
      `SELECT ordinal,finding_key,protected_item FROM control_audit_check_findings
       WHERE company_id=$1::uuid AND job_id=$2::uuid AND generation=1 AND ordinal>$3
       ORDER BY ordinal LIMIT $4`, [COMPANY, jobId, ordinal, BATCH]);
    pageMs.push(Number(process.hrtime.bigint() - p) / 1e6);
    if (!page.rows.length) break;
    const v = process.hrtime.bigint();
    for (const r of page.rows) { verifyCheckItem(r.protected_item as SealedCheckItem); rows++; }
    verifyMs.push(Number(process.hrtime.bigint() - v) / 1e6);
    ordinal = page.rows[page.rows.length - 1].ordinal;
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }
  const wallMs = Number(process.hrtime.bigint() - t) / 1e6;
  await c.end();
  return {rowsVerified: rows, wallMs, pageMs: stats(pageMs), verifyMs: stats(verifyMs),
    rssStartBytes: rss0, rssPeakBytes: peakRss, rssDeltaBytes: peakRss - rss0, pageSize: BATCH};
}

/**
 * M11: kill the writer mid-stream at 25/50/75 %, then measure how long the
 * reclaim (rollback visible + next generation claimable) and the re-run take.
 */
async function m11(sealed: SealedCheckItem[], keys: string[]) {
  const results: Record<string, unknown> = {};
  for (const fraction of [0.25, 0.5, 0.75]) {
    const c = conn(); await c.connect();
    await c.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({sub: PERSON})]);
    const {jobId, leaseId} = await newRunningJob(c, 600);
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await c.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({sub: PERSON})]);
    await c.query(`SELECT set_config('app.current_company_id',$1,true)`, [COMPANY]);
    const pid = (await c.query('SELECT pg_backend_pid() AS p')).rows[0].p;
    const cutoff = Math.floor(N_FINDINGS * fraction);
    const t0 = process.hrtime.bigint();
    let killed = false;
    const killer = conn(); await killer.connect();
    try {
      await insertBatches(c, jobId, leaseId, sealed.slice(0, cutoff), keys, false, 0);
      // Hard kill: terminate the backend, which is what a SIGKILLed worker looks
      // like to the server — the transaction rolls back completely.
      await killer.query('SELECT pg_terminate_backend($1)', [pid]);
      killed = true;
      await c.query('SELECT 1');
    } catch { /* connection is gone, as intended */ }
    const killMs = Number(process.hrtime.bigint() - t0) / 1e6;
    await c.end().catch(() => undefined);

    const r = conn(); await r.connect();
    const reclaimStart = process.hrtime.bigint();
    const left = (await r.query(
      `SELECT count(*)::int AS n FROM control_audit_check_findings WHERE job_id=$1::uuid`, [jobId])).rows[0].n;
    // Reclaim: the poller's own predicate, then generation+1.
    await r.query(`UPDATE control_audit_jobs SET lease_expires_at=clock_timestamp()-interval '1 second'
      WHERE company_id=$1::uuid AND job_id=$2::uuid`, [COMPANY, jobId]);
    const claim = await r.query(
      `UPDATE control_audit_jobs SET state='running',attempts=attempts+1,generation=generation+1,
        lease_id=gen_random_uuid(),lease_expires_at=clock_timestamp()+interval '600 seconds'
       WHERE company_id=$1::uuid AND job_id=$2::uuid
        AND (state='queued' OR (state='running' AND lease_expires_at<=clock_timestamp()))
       RETURNING generation`, [COMPANY, jobId]);
    const reclaimMs = Number(process.hrtime.bigint() - reclaimStart) / 1e6;

    // Completion at the new generation: the whole 100k again.
    await r.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({sub: PERSON})]);
    await r.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const gen = claim.rows[0].generation;
    const t2 = process.hrtime.bigint();
    for (let i = 0; i < sealed.length; i += BATCH) {
      const slice = sealed.slice(i, i + BATCH);
      await r.query(
        `INSERT INTO control_audit_check_findings(company_id,job_id,generation,ordinal,finding_key,protected_item)
         SELECT $1::uuid,$2::uuid,$6::int,o,k,p::jsonb FROM unnest($3::int[],$4::text[],$5::text[]) AS t(o,k,p)`,
        [COMPANY, jobId, slice.map((_, k) => i + k), keys.slice(i, i + BATCH), slice.map(s => JSON.stringify(s)), gen]);
    }
    const rerunMs = Number(process.hrtime.bigint() - t2) / 1e6;
    await r.query('COMMIT');
    await r.query(`DELETE FROM control_audit_check_findings WHERE job_id=$1::uuid`, [jobId]);
    await r.end(); await killer.end();
    results[`killAt${Math.round(fraction * 100)}pct`] = {
      rowsWrittenBeforeKill: cutoff, killed, msToKillPoint: killMs,
      rowsVisibleAfterKill: left, reclaimMs, newGeneration: gen, rerunMs,
      totalRecoveryMs: reclaimMs + rerunMs,
    };
  }
  return results;
}

/** M12: what happens when the final UPDATE lands after lease expiry. */
async function m12(sealed: SealedCheckItem[], keys: string[]) {
  const out: Record<string, unknown> = {};

  // (a) inserts that cross the lease expiry, under the RLS WITH CHECK
  const c = conn(); await c.connect();
  await c.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({sub: PERSON})]);
  const {jobId, leaseId} = await newRunningJob(c, 3);
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  await c.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({sub: PERSON})]);
  await c.query(`SELECT set_config('app.current_company_id',$1,true)`, [COMPANY]);
  await c.query('SET LOCAL ROLE app_user');
  const t = process.hrtime.bigint();
  let failedAtRow: number | null = null, failure: string | null = null;
  let slept = false;
  try {
    // Stall once, long enough that the remaining batches land after the lease
    // has expired — the case §4 says must fail at the next write.
    await insertBatches(c, jobId, leaseId, sealed, keys, true, 0, async n => {
      if (!slept && n >= BATCH) { slept = true; await new Promise(r => setTimeout(r, 4000)); }
    });
  } catch (e) { failure = (e as Error).message; }
  if (failure) {
    await c.query('ROLLBACK');
    await c.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({sub: PERSON})]);
    failedAtRow = (await c.query(`SELECT count(*)::int AS n FROM control_audit_check_findings WHERE job_id=$1::uuid`, [jobId])).rows[0].n;
  } else { await c.query('COMMIT'); }
  out.insertsCrossingExpiry = {
    leaseSeconds: 3, elapsedMs: Number(process.hrtime.bigint() - t) / 1e6,
    refusedByRls: failure !== null, error: failure, rowsVisibleAfterRefusal: failedAtRow,
  };
  await c.query(`DELETE FROM control_audit_check_findings WHERE job_id=$1::uuid`, [jobId]).catch(() => undefined);
  await c.end();

  // (b) the lease-fenced final UPDATE landing after expiry
  const d = conn(); await d.connect();
  const {jobId: j2, leaseId: l2} = await newRunningJob(d, 2);
  await new Promise(r => setTimeout(r, 2500));
  const fence = await d.query(
    `UPDATE control_audit_jobs SET state='succeeded',completed_at=clock_timestamp()
     WHERE company_id=$1::uuid AND job_id=$2::uuid AND generation=1
      AND lease_id=$3::uuid AND lease_expires_at>clock_timestamp() RETURNING job_id`,
    [COMPANY, j2, l2]);
  out.leaseFencedFinalUpdate = {
    leaseSeconds: 2, waitedMs: 2500, rowsUpdated: fence.rowCount,
    verdict: fence.rowCount === 0 ? 'refused after expiry (fence holds)' : 'ACCEPTED AFTER EXPIRY',
  };
  await d.end();
  return out;
}

async function main() {
  const which = process.argv[2] ?? 'all';
  const out: Record<string, unknown> = {};
  if (which === 'all' || which === 'm6') {
    const r = await m6(); out.M6 = r;
    if (which === 'all') out.M10 = await m10(r.m10JobId as string);
  }
  if (which === 'm10') out.M10 = await m10(process.argv[3]!);
  if (which === 'all' || which === 'm11' || which === 'm12') {
    const sealed: SealedCheckItem[] = [], keys: string[] = [];
    for (let i = 0; i < N_FINDINGS; i++) {
      const f = makeFinding(i);
      sealed.push(sealCheckItem(f));
      keys.push(findingKey(COMPANY, f.checkId, f.kind, f.entities[0]!.entityId));
    }
    if (which !== 'm12') out.M11 = await m11(sealed, keys);
    if (which !== 'm11') out.M12 = await m12(sealed, keys);
  }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}
main().catch(e => { process.stderr.write(String((e as Error).stack) + '\n'); process.exit(1); });
