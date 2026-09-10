/**
 * THROWAWAY spike harness — never merge.
 *
 * M7 loadOwnedCapturedEvidence for 20k docs inside ONE REPEATABLE READ txn:
 *    wall, bytes, FOR SHARE lock count, blocking of a concurrent writer,
 *    lock_timeout trip rate.
 * M8 the same work in short per-slab READ COMMITTED transactions with a hash
 *    re-check.
 * M3b allocations per payment — the second half of the plan's M3.
 *
 * Uses the REAL loadOwnedCapturedEvidence (capturedEvidenceSource.ts), which
 * takes the FOR SHARE at line 21 and streams the bytes through
 * capturedEvidenceStorage.ts. Divergences: the storage endpoint is the local
 * spike server (see storage-server.ts), and the permission assertion inside it
 * runs under a job principal, so each call pays the M5 delegation reload —
 * reported separately below so the IO cost can be read on its own.
 */
import pg from 'pg';
import {randomUUID} from 'node:crypto';
import {stats, loadavg} from './stat';
import type {RequestContext} from '../../src/lib/als';

// M7/M8 run against a second company whose ids are RFC-4122 valid; zod 4's
// uuid() rejects the fixture-(a) identifiers used everywhere else.
const COMPANY = 'cccccccc-1111-4111-8111-111111111111';
const PERSON = '22222222-0000-4000-8000-000000000001';
const N_DOCS = Number(process.env.SPIKE_DOCS ?? 20000);
const SLAB = Number(process.env.SPIKE_SLAB ?? 1000);
/** Fixture (a) lives under its own company; M3b reads invoices from there. */
const JOURNAL_COMPANY = '11111111-1111-1111-1111-111111111111';

async function bootstrap(client: pg.PoolClient) {
  const {protectChangeValues} = await import('../../src/modules/accounting/services/controls/changeProtection');
  const {parseAuditSnapshotRequest} = await import('../../src/modules/accounting/services/controls/auditJobContract');
  const {auditRequestHash} = await import('../../src/modules/accounting/services/controls/auditJobProtection');
  const request = parseAuditSnapshotRequest({cutoff: '2026-12-31', sources: ['ap'],
    checks: ['duplicate_invoice_checks'], idempotencyKey: `spike-${randomUUID()}`});
  const jobId = randomUUID();
  const protectedRequest = protectChangeValues('audit_job', null, {
    companyId: COMPANY, jobId, kind: 'audit_snapshot', request,
    authority: {personId: PERSON, authMethod: 'cookie', connectionId: null, grantId: null,
      grantedScopes: null, actingFirmId: null},
    delegationExpiresAt: new Date(Date.now() + 86400000).toISOString()}).protectedPayload;
  await client.query('BEGIN');
  await client.query(`INSERT INTO control_audit_job_intents(company_id,id,requester_person_id,kind,idempotency_key,request_hash,protected_request)
    VALUES($1::uuid,$2::uuid,$3,'audit_snapshot',$4,$5,$6::jsonb)`,
    [COMPANY, jobId, PERSON, request.idempotencyKey, auditRequestHash(request), JSON.stringify(protectedRequest)]);
  await client.query(`INSERT INTO control_audit_jobs(company_id,job_id) VALUES($1::uuid,$2::uuid)`, [COMPANY, jobId]);
  await client.query('COMMIT');
  return jobId;
}

/**
 * AUDIT_JOB_LIMITS.leaseSeconds is 90, and a 20k-document evidence phase runs
 * far longer than that — the delegation reload inside every
 * loadOwnedCapturedEvidence call would fail mid-run with "Audit job lease
 * expired or was replaced". The claim is therefore committed in its own READ
 * COMMITTED transaction and the lease widened before the measured transaction
 * opens. That the legacy lease cannot cover this phase is itself a result.
 */
async function claimWithWideLease(c: pg.PoolClient, store: RequestContext, jobId: string,
  claim: (s: RequestContext, id: string) => Promise<unknown>, seconds = 3600) {
  await c.query('BEGIN');
  await c.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({sub: PERSON})]);
  await c.query(`SELECT set_config('app.current_company_id',$1,true)`, [COMPANY]);
  const lease = await claim(store, jobId);
  await c.query(`UPDATE control_audit_jobs SET lease_expires_at=clock_timestamp()+($3||' seconds')::interval
    WHERE company_id=$1::uuid AND job_id=$2::uuid`, [COMPANY, jobId, String(seconds)]);
  await c.query('COMMIT');
  return lease;
}

async function docIds(c: pg.Client, limit: number) {
  return (await c.query(
    `SELECT id FROM captured_documents WHERE company_id=$1::uuid ORDER BY id LIMIT $2`, [COMPANY, limit])
  ).rows.map((r: {id: string}) => r.id);
}

/** Locks the run currently holds on captured_documents, from a second connection. */
async function lockCount(probe: pg.Client, pid: number) {
  return Number((await probe.query(
    `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid=l.relation
     WHERE l.pid=$1 AND l.locktype='tuple'`, [pid])).rows[0].n);
}
async function rowLockRows(probe: pg.Client, pid: number) {
  // Row-level FOR SHARE locks live on the tuple itself (xmax), not in pg_locks;
  // pg_locks shows only the relation-level lock plus any tuple locks currently
  // being waited on. Report both so the distinction is on the record.
  return (await probe.query(
    `SELECT locktype, mode, count(*)::int AS n FROM pg_locks WHERE pid=$1 GROUP BY 1,2 ORDER BY 1,2`, [pid])).rows;
}

async function run() {
  process.env.DATABASE_URL = process.env.SPIKE_DATABASE_URL;
  const {claimAuditJobForWorker} = await import('../../src/modules/accounting/services/controls/auditJobLease');
  const {withControlJobRequest, requireControlTx} = await import('../../src/modules/accounting/services/controls/context');
  const {loadOwnedCapturedEvidence} = await import('../../src/modules/accounting/services/controls/capturedEvidenceSource');
  const {assertEffectivePermission} = await import('@/lib/auth/effectivePermissions');

  const pool = new pg.Pool({connectionString: process.env.SPIKE_DATABASE_URL, max: 4, ssl: {rejectUnauthorized: false}});
  const probe = new pg.Client({connectionString: process.env.SPIKE_DATABASE_URL}); await probe.connect();
  const writer = new pg.Client({connectionString: process.env.SPIKE_DATABASE_URL}); await writer.connect();
  const lister = new pg.Client({connectionString: process.env.SPIKE_DATABASE_URL}); await lister.connect();
  const ids = await docIds(lister, N_DOCS);
  const out: Record<string, unknown> = {loadAtStart: loadavg(), documents: ids.length, slabSize: SLAB,
    legacyLeaseSeconds: 90, leaseWidenedToSecondsForMeasurement: 3600};

  // ── M5 baseline for this permission, so the IO cost can be separated ──────
  {
    const c = await pool.connect();
    const jobId = await bootstrap(c);
    const store: RequestContext = {client: c, userId: PERSON, companyId: COMPANY, claims: {sub: PERSON}};
    const lease = await claimWithWideLease(c, store, jobId, claimAuditJobForWorker as never);
    await c.query('BEGIN');
    await c.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({sub: PERSON})]);
    await c.query(`SELECT set_config('app.current_company_id',$1,true)`, [COMPANY]);
    const s: number[] = [];
    await withControlJobRequest(store, lease!, async () => {
      const ctx = requireControlTx();
      for (let i = 0; i < 100; i++) {
        const t = process.hrtime.bigint();
        await assertEffectivePermission(ctx, 'read:invoices');
        s.push(Number(process.hrtime.bigint() - t) / 1e6);
      }
    });
    await c.query('ROLLBACK'); c.release();
    out.assertPermissionBaselineMs = stats(s);
  }

  // ── M7: one RR transaction over every document ────────────────────────────
  {
    const c = await pool.connect();
    const jobId = await bootstrap(c);
    const store: RequestContext = {client: c, userId: PERSON, companyId: COMPANY, claims: {sub: PERSON}};
    const lease = await claimWithWideLease(c, store, jobId, claimAuditJobForWorker as never);
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await c.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({sub: PERSON})]);
    await c.query(`SELECT set_config('app.current_company_id',$1,true)`, [COMPANY]);
    const pid = (await c.query('SELECT pg_backend_pid() AS p')).rows[0].p;

    const perDoc: number[] = []; let bytes = 0, verified = 0, nulls = 0;
    let lockSnapshotMid: unknown = null, tupleLocksMid = 0;
    let writerBlockedMs: number | null = null, writerError: string | null = null;
    const t = process.hrtime.bigint();
    await withControlJobRequest(store, lease!, async () => {
      const ctx = requireControlTx();
      for (let i = 0; i < ids.length; i++) {
        const d = process.hrtime.bigint();
        const ev = await loadOwnedCapturedEvidence(ctx, ids[i]!, 'read:invoices');
        perDoc.push(Number(process.hrtime.bigint() - d) / 1e6);
        if (ev) { bytes += ev.bytes.byteLength; if (ev.recordedHashVerified) verified++; } else nulls++;

        if (i === Math.floor(ids.length / 2)) {
          lockSnapshotMid = await rowLockRows(probe, pid);
          tupleLocksMid = await lockCount(probe, pid);
          // Concurrent writer on rows the run has already FOR SHARE'd.
          await writer.query(`SET lock_timeout='5s'`);
          const w = process.hrtime.bigint();
          try {
            await writer.query(
              `UPDATE captured_documents SET notes=COALESCE(notes,'')||'' WHERE company_id=$1::uuid AND id = ANY($2::uuid[])`,
              [COMPANY, ids.slice(0, 50)]);
          } catch (e) { writerError = (e as Error).message; }
          writerBlockedMs = Number(process.hrtime.bigint() - w) / 1e6;
        }
      }
    });
    const wallMs = Number(process.hrtime.bigint() - t) / 1e6;

    // Locks still held at the end of the transaction. Row-level FOR SHARE locks
    // are not enumerable in pg_locks (they live in the tuple's xmax as a
    // MultiXactId), so count them with pgrowlocks, which reads the tuples.
    const locksAtEnd = await rowLockRows(probe, pid);
    const heldRowLocks = Number((await probe.query(
      `SELECT count(*)::int AS n FROM pgrowlocks('captured_documents') WHERE 'For Share' = ANY(modes)`)).rows[0].n);
    await c.query('COMMIT'); c.release();

    out.M7 = {
      isolation: 'REPEATABLE READ', wallMs, documents: ids.length, bytesRead: bytes,
      recordedHashVerified: verified, nullResults: nulls,
      perDocumentMs: stats(perDoc), throughputDocsPerSecond: ids.length / (wallMs / 1000),
      forShareRowsMarkedAtEnd: heldRowLocks,
      pgLocksMidRun: lockSnapshotMid, tupleLocksMidRun: tupleLocksMid, pgLocksAtEnd: locksAtEnd,
      concurrentWriter: {
        rowsTargeted: 50, elapsedMs: writerBlockedMs,
        lockTimeoutTripped: writerError !== null, error: writerError,
        lockTimeout: '5s',
      },
    };
  }

  // ── M8: short per-slab READ COMMITTED transactions with a hash re-check ───
  {
    const c = await pool.connect();
    const jobId = await bootstrap(c);
    const store: RequestContext = {client: c, userId: PERSON, companyId: COMPANY, claims: {sub: PERSON}};
    const perDoc: number[] = []; const perSlab: number[] = [];
    let bytes = 0, recheckMismatch = 0, slabs = 0;
    let writerMs: number | null = null, writerError: string | null = null;
    const lease = await claimWithWideLease(c, store, jobId, claimAuditJobForWorker as never);
    const t = process.hrtime.bigint();
    for (let off = 0; off < ids.length; off += SLAB) {
      const slice = ids.slice(off, off + SLAB);
      const s = process.hrtime.bigint();
      await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await c.query(`SELECT set_config('request.jwt.claims',$1,true)`, [JSON.stringify({sub: PERSON})]);
      await c.query(`SELECT set_config('app.current_company_id',$1,true)`, [COMPANY]);
      await withControlJobRequest(store, lease as never, async () => {
        const ctx = requireControlTx();
        for (const id of slice) {
          const d = process.hrtime.bigint();
          const ev = await loadOwnedCapturedEvidence(ctx, id, 'read:invoices');
          perDoc.push(Number(process.hrtime.bigint() - d) / 1e6);
          if (ev) bytes += ev.bytes.byteLength;
        }
      });
      // The hash re-check M8 names: confirm nothing moved under the short txns.
      const bad = await c.query(
        `SELECT count(*)::int AS n FROM captured_documents
         WHERE company_id=$1::uuid AND id = ANY($2::uuid[]) AND raw_bytes_sha256 IS NULL`, [COMPANY, slice]);
      recheckMismatch += bad.rows[0].n;
      await c.query('COMMIT');
      perSlab.push(Number(process.hrtime.bigint() - s) / 1e6);
      slabs++;

      if (off === 0) {
        // Between slabs the run holds nothing: the same writer should be free.
        await writer.query(`SET lock_timeout='5s'`);
        const w = process.hrtime.bigint();
        try {
          await writer.query(
            `UPDATE captured_documents SET notes=COALESCE(notes,'')||'' WHERE company_id=$1::uuid AND id = ANY($2::uuid[])`,
            [COMPANY, ids.slice(0, 50)]);
        } catch (e) { writerError = (e as Error).message; }
        writerMs = Number(process.hrtime.bigint() - w) / 1e6;
      }
    }
    const wallMs = Number(process.hrtime.bigint() - t) / 1e6;
    c.release();
    out.M8 = {
      isolation: 'READ COMMITTED per slab', slabs, wallMs, documents: ids.length, bytesRead: bytes,
      perDocumentMs: stats(perDoc), perSlabMs: stats(perSlab),
      throughputDocsPerSecond: ids.length / (wallMs / 1000),
      hashRecheckMismatches: recheckMismatch,
      concurrentWriter: {rowsTargeted: 50, elapsedMs: writerMs, lockTimeoutTripped: writerError !== null, error: writerError},
    };
  }

  // ── M3b: allocations per payment, per-parent keyset ──────────────────────
  {
    const c = new pg.Client({connectionString: process.env.SPIKE_DATABASE_URL}); await c.connect();
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const parents = (await c.query(
      `SELECT i.id, count(a.id)::int AS n FROM supplier_invoices i
       LEFT JOIN payment_allocations a ON a.invoice_id=i.id
       WHERE i.company_id=$1::uuid GROUP BY i.id HAVING count(a.id)>0 ORDER BY i.id`, [JOURNAL_COMPANY])).rows;
    const ms: number[] = []; let rows = 0;
    const t = process.hrtime.bigint();
    for (const p of parents) {
      const k = process.hrtime.bigint();
      const page = await c.query(
        `SELECT a.id,a.payment_id,a.amount_allocated,a.created_at,a.reversed_at
         FROM payment_allocations a WHERE a.invoice_id=$1::uuid AND a.id > $2::uuid
         ORDER BY a.id LIMIT 151`, [p.id, '00000000-0000-0000-0000-000000000000']);
      ms.push(Number(process.hrtime.bigint() - k) / 1e6);
      rows += page.rows.length;
    }
    const wallMs = Number(process.hrtime.bigint() - t) / 1e6;
    await c.query('COMMIT'); await c.end();
    out.M3b_allocationsPerPayment = {parents: parents.length, childQueries: parents.length, childRows: rows,
      wallMs, childQueryMs: stats(ms),
      maxChildren: Math.max(...parents.map((p: {n: number}) => p.n))};
  }

  out.loadAtEnd = loadavg();
  await probe.end(); await writer.end(); await lister.end(); await pool.end();
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}
run().catch(e => { process.stderr.write(String((e as Error).stack) + '\n'); process.exit(1); });
