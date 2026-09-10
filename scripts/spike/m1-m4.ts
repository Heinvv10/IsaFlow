/**
 * THROWAWAY spike harness — never merge.
 * M1 journal cursor wall / first-FETCH / per-FETCH percentiles
 * M2 temp bytes and sort method, with and without an expression index
 * M3 per-parent child keyset cost
 * M4 preceding count(*) versus streamed count
 * M9 age(backend_xmin) sampled through the run
 * M13 cross-writer blocking on gl_journal_entries during the RR transaction
 */
import pg from 'pg';
import {analyseJournalRisks, type JournalRiskRow, type JournalThreshold} from '../../src/modules/accounting/services/controls/journalRiskAnalysis';
import {journalCursorSelect, CHANGE_KEYSET_SQL, ORDER_BY} from './journalCursorSql';

const URL = process.env.SPIKE_DATABASE_URL!;
const COMPANY = '11111111-1111-1111-1111-111111111111';
const FETCH_ROWS = Number(process.env.SPIKE_FETCH_ROWS ?? 1000);
const MAX_CHILDREN = Number(process.env.SPIKE_MAX_CHILDREN ?? 200);

import {stats, loadavg} from './stat';

interface Row extends JournalRiskRow { lineCount: number; changeCount: number; reversalOwned: boolean }

/** Slab key exactly as analyseJournalRisks groups: [day, personId, currency]. */
function slabKey(r: Row): string {
  const at = r.actualAt === null ? null : new Date(r.actualAt as string);
  const day = at ? new Date(at.getTime() + 2 * 3600000).toISOString().slice(0, 10) : '';
  return JSON.stringify([day, r.personId, r.currency]);
}

async function measure() {
  const out: Record<string, unknown> = {};
  const client = new pg.Client({connectionString: URL});
  await client.connect();
  const [{server_version}] = (await client.query('SHOW server_version')).rows;
  out.serverVersion = server_version;
  out.loadAtStart = loadavg();

  // ── thresholds (the adapter loads all active rules, no LIMIT 101) ──────────
  const rulesStart = process.hrtime.bigint();
  const policies = (await client.query(
    `SELECT id,control_version AS version,condition_value::text AS amount,condition_operator AS operator,
      condition_field,aggregate_window_days,aggregate_by FROM approval_rules WHERE company_id=$1::uuid
      AND document_type='journal_entry' AND is_active=true ORDER BY id`, [COMPANY])).rows;
  const thresholds = policies.filter((p: Record<string, unknown>) =>
    ['amount', 'total'].includes(p.condition_field as string)
    && ['greater_than', 'greater_equal'].includes(p.operator as string)
    && p.aggregate_window_days === null && p.aggregate_by === null) as JournalThreshold[];
  out.thresholdLoadMs = Number(process.hrtime.bigint() - rulesStart) / 1e6;
  out.thresholdCount = thresholds.length;

  // ── M4 preceding count(*) ─────────────────────────────────────────────────
  const m4: Record<string, unknown> = {};
  for (const label of ['cold', 'warm']) {
    const t = process.hrtime.bigint();
    const c = await client.query(`SELECT count(*)::int AS n FROM gl_journal_entries j WHERE j.company_id=$1::uuid AND j.status='posted'`, [COMPANY]);
    m4[`precedingCountMs_${label}`] = Number(process.hrtime.bigint() - t) / 1e6;
    m4.precedingCount = c.rows[0].n;
  }
  out.M4 = m4;

  // ── M9 xmin sampler + M13 cross-writer probe (separate connections) ───────
  const sampler = new pg.Client({connectionString: URL}); await sampler.connect();
  const writer = new pg.Client({connectionString: URL}); await writer.connect();
  const xminSamples: Array<{tSec: number; age: number | null; load: number}> = [];
  const t0 = Date.now();
  let sampling = true;
  const samplerLoop = (async () => {
    while (sampling) {
      try {
        const r = await sampler.query(
          `SELECT age(backend_xmin) AS age FROM pg_stat_activity WHERE application_name=$1 AND backend_xmin IS NOT NULL`,
          ['spike-check-run']);
        xminSamples.push({tSec: (Date.now() - t0) / 1000, age: r.rows[0]?.age ?? null, load: loadavg()});
      } catch { /* sampler is best effort */ }
      await new Promise(r => setTimeout(r, 2000));
    }
  })();

  // ── M1 / M3: the run itself, inside one REPEATABLE READ transaction ───────
  await client.query(`SET application_name='spike-check-run'`);
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  const runStart = process.hrtime.bigint();

  await client.query(`DECLARE c NO SCROLL CURSOR FOR ${journalCursorSelect()}`, [COMPANY]);
  const declareMs = Number(process.hrtime.bigint() - runStart) / 1e6;

  const fetchMs: number[] = [];
  const childMs: number[] = [];
  const analyseMs: number[] = [];
  let populationCount = 0, childQueries = 0, childRows = 0, findingCount = 0, overflowParents = 0;
  let firstFetchMs = 0;
  let carry: Row[] = [];
  let carryKey: string | null = null;
  let slabCount = 0;

  const runSlab = (slab: Row[]) => {
    const a = process.hrtime.bigint();
    findingCount += analyseJournalRisks(slab, thresholds).length;
    analyseMs.push(Number(process.hrtime.bigint() - a) / 1e6);
    slabCount++;
  };

  for (let fetchNo = 0; ; fetchNo++) {
    const f = process.hrtime.bigint();
    const res = await client.query(`FETCH ${FETCH_ROWS} FROM c`);
    const ms = Number(process.hrtime.bigint() - f) / 1e6;
    fetchMs.push(ms);
    if (fetchNo === 0) firstFetchMs = ms;
    if (!res.rows.length) break;
    populationCount += res.rows.length;

    for (const raw of res.rows as Row[]) {
      // M3: per-parent child keyset, only where the parent has children.
      if (raw.changeCount > 0) {
        const changes: Array<{id: string; action: string; periodState: string | null; periodEventId: string | null}> = [];
        let after: [string, string] = ['1970-01-01T00:00:00Z', '00000000-0000-0000-0000-000000000000'];
        for (;;) {
          const limit = Math.min(FETCH_ROWS, MAX_CHILDREN - changes.length + 1);
          const k = process.hrtime.bigint();
          const page = await client.query(CHANGE_KEYSET_SQL,
            [COMPANY, raw.id, limit,
              (raw as unknown as {fiscal_period_id?: string}).fiscal_period_id ?? null, after[0], after[1]]);
          childMs.push(Number(process.hrtime.bigint() - k) / 1e6);
          childQueries++; childRows += page.rows.length;
          for (const c of page.rows) changes.push({id: c.id, action: c.action, periodState: c.periodState, periodEventId: c.periodEventId});
          // A short page is the last page: no terminating round trip.
          if (page.rows.length < limit || changes.length >= MAX_CHILDREN) { if (changes.length > MAX_CHILDREN) overflowParents++; break; }
          const last = page.rows[page.rows.length - 1];
          after = [new Date(last.occurred_at).toISOString(), last.id];
        }
        raw.changes = changes.slice(0, MAX_CHILDREN);
      }
      const key = slabKey(raw);
      if (carryKey !== null && key !== carryKey) { runSlab(carry); carry = []; }
      carryKey = key; carry.push(raw);
    }
  }
  if (carry.length) runSlab(carry);

  const streamMs = Number(process.hrtime.bigint() - runStart) / 1e6;

  // ── M13: does a concurrent writer block while the RR transaction is open? ──
  const w = process.hrtime.bigint();
  await writer.query(`SET lock_timeout='5s'`);
  let m13Blocked: string | null = null;
  try {
    await writer.query(`UPDATE gl_journal_entries SET description=description||'' WHERE company_id=$1::uuid AND status='posted' AND entry_date=DATE '2025-03-03'`, [COMPANY]);
  } catch (e) { m13Blocked = (e as Error).message; }
  const m13Ms = Number(process.hrtime.bigint() - w) / 1e6;

  await client.query('COMMIT');
  const totalMs = Number(process.hrtime.bigint() - runStart) / 1e6;
  sampling = false; await samplerLoop;

  out.M1 = {
    fetchRows: FETCH_ROWS, declareCursorMs: declareMs, firstFetchMs,
    totalStreamMs: streamMs, totalTxnMs: totalMs, populationCount,
    fetchLatencyMs: stats(fetchMs), analyseSlabMs: stats(analyseMs), slabCount, findingCount,
  };
  out.M3 = {maxChildrenPerParent: MAX_CHILDREN, childQueries, childRows, overflowParents,
    childQueryMs: stats(childMs), childTotalMs: stats(childMs).sum};
  out.M9 = {samples: xminSamples, maxAge: Math.max(0, ...xminSamples.map(s => Number(s.age ?? 0)))};
  out.M13 = {concurrentUpdateMs: m13Ms, lockTimeoutTripped: m13Blocked !== null, error: m13Blocked};
  out.loadAtEnd = loadavg();

  await sampler.end(); await writer.end(); await client.end();
  return out;
}

/** M2: sort method and temp bytes, with and without the expression index. */
async function m2() {
  const client = new pg.Client({connectionString: URL});
  await client.connect();
  const results: Record<string, unknown> = {};

  const explain = async (label: string) => {
    const r = await client.query(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${journalCursorSelect()}`, [COMPANY]);
    const plan = JSON.stringify(r.rows[0]['QUERY PLAN']);
    const sortMethods = [...plan.matchAll(/"Sort Method":"([^"]+)"/g)].map(m => m[1]);
    const sortSpaceKb = [...plan.matchAll(/"Sort Space Used":(\d+)/g)].map(m => Number(m[1]));
    const sortSpaceType = [...plan.matchAll(/"Sort Space Type":"([^"]+)"/g)].map(m => m[1]);
    const exec = JSON.parse(JSON.stringify(r.rows[0]['QUERY PLAN']))[0]['Execution Time'];
    results[label] = {sortMethods, sortSpaceUsedKb: sortSpaceKb, sortSpaceType, executionMs: exec,
      tempReadBlocks: [...plan.matchAll(/"Temp Read Blocks":(\d+)/g)].map(m => Number(m[1])).reduce((a, b) => a + b, 0),
      tempWrittenBlocks: [...plan.matchAll(/"Temp Written Blocks":(\d+)/g)].map(m => Number(m[1])).reduce((a, b) => a + b, 0),
      workMem: (await client.query('SHOW work_mem')).rows[0].work_mem};
  };

  await explain('withoutIndex');

  // `timezone(text, timestamptz)` is IMMUTABLE in PG16 (pg_proc.provolatile='i'),
  // so the plan's ORDER BY key as literally written IS directly indexable — no
  // wrapper function is needed. Build exactly that index and re-measure the
  // unchanged query.
  results.timezoneFnVolatility = (await client.query(
    `SELECT provolatile FROM pg_proc WHERE proname='timezone'
     AND pg_get_function_arguments(oid) LIKE 'text,%timestamp with time zone%'`)).rows[0]?.provolatile;

  const idxStart = process.hrtime.bigint();
  await client.query(`CREATE INDEX spike_sort_expr ON gl_journal_entries
    (company_id, (((COALESCE(posted_at,created_at)) AT TIME ZONE 'Africa/Johannesburg')::date),
     (COALESCE(posted_by,created_by)::text), id) WHERE status='posted'`);
  results.indexBuildMs = Number(process.hrtime.bigint() - idxStart) / 1e6;
  results.indexSizeBytes = (await client.query(`SELECT pg_relation_size('spike_sort_expr') AS b`)).rows[0].b;
  await client.query('ANALYZE gl_journal_entries');

  await explain('withIndex');
  const withIdx = results.withIndex as Record<string, unknown>;
  const r2 = await client.query(`EXPLAIN (FORMAT JSON) ${journalCursorSelect()}`, [COMPANY]);
  withIdx.usedIndex = JSON.stringify(r2.rows[0]['QUERY PLAN']).includes('spike_sort_expr');

  // The planner does not choose it on cost. Force it, to show what the index
  // is worth if T2 decides the spill is the thing to remove.
  await client.query('SET enable_seqscan=off'); await client.query('SET enable_sort=off');
  await explain('withIndexForced');
  (results.withIndexForced as Record<string, unknown>).usedIndex =
    JSON.stringify((await client.query(`EXPLAIN (FORMAT JSON) ${journalCursorSelect()}`, [COMPANY]))
      .rows[0]['QUERY PLAN']).includes('spike_sort_expr');
  await client.query('RESET enable_seqscan'); await client.query('RESET enable_sort');

  // Same query with enough work_mem to keep the sort in memory.
  await client.query(`SET work_mem='64MB'`);
  await explain('withIndexWorkMem64MB');
  await client.query('RESET work_mem');
  results.orderByAsWritten = ORDER_BY;
  await client.query('DROP INDEX IF EXISTS spike_sort_expr');
  await client.end();
  return results;
}

/**
 * M3 alternative the go/no-go may hinge on: one child query per FETCH slab
 * (`entity_id = ANY($2)`) instead of one per parent. Not what the plan proposes;
 * measured so the later plan has the number.
 */
async function m3Batched() {
  const client = new pg.Client({connectionString: URL});
  await client.connect();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  await client.query(`DECLARE c NO SCROLL CURSOR FOR ${journalCursorSelect()}`, [COMPANY]);
  const batchMs: number[] = []; let queries = 0, rows = 0, parents = 0;
  const t = process.hrtime.bigint();
  for (;;) {
    const res = await client.query(`FETCH ${FETCH_ROWS} FROM c`);
    if (!res.rows.length) break;
    const ids = res.rows.filter((r: Row) => r.changeCount > 0).map((r: Row) => r.id);
    parents += ids.length;
    if (!ids.length) continue;
    const k = process.hrtime.bigint();
    const page = await client.query(
      `SELECT x.entity_id,x.id,x.action,x.new_version,x.occurred_at
       FROM control_change_events x
       WHERE x.company_id=$1::uuid AND x.entity_type='journal_entry' AND x.entity_id = ANY($2::text[])
        AND x.action NOT IN ('baseline_observed','journal.post')
       ORDER BY x.entity_id,x.occurred_at,x.id`, [COMPANY, ids]);
    batchMs.push(Number(process.hrtime.bigint() - k) / 1e6);
    queries++; rows += page.rows.length;
  }
  const totalMs = Number(process.hrtime.bigint() - t) / 1e6;
  await client.query('COMMIT'); await client.end();
  return {note: 'one query per FETCH slab, no per-parent period-history LATERAL',
    parents, queries, rows, totalMs, batchQueryMs: stats(batchMs)};
}

async function main() {
  const which = process.argv[2] ?? 'all';
  const out: Record<string, unknown> = {};
  if (which === 'all' || which === 'm2') out.M2 = await m2();
  if (which === 'm3batch') out.M3batched = await m3Batched();
  if (which === 'all' || which === 'run') Object.assign(out, await measure());
  if (which === 'all') out.M3batched = await m3Batched();
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}
main().catch(e => { process.stderr.write(String(e && (e as Error).stack) + '\n'); process.exit(1); });
