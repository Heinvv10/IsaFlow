/**
 * Wave 7 AD1 (W6 part 1; migration 1063): no application file writes payroll_run_headers.status or approval_history,
 * or deletes a header, itself; each transition calls its definer, from the one service that owns it. AD2 revokes the
 * direct UPDATE, so a writer this census misses would start failing in production with 42501.
 *
 * Wave 7 AD2 (migration 1066) revoked it: app_user holds no UPDATE on status or approval_history and no DELETE on the
 * table. The census now also covers scripts/ (only the listed scripts, which run as the database login, may write them)
 * and every SQL function the migrations leave defined (only the eight 1063 definers may).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadMigrationFiles } from '../../../../scripts/lib/migrationFiles';
import { LEGACY_ROLE_MAP } from '@/lib/auth/companyRoles';
import { DEFAULT_WRITE_ROLES } from '@/lib/auth/writeRoles';

const source = (path: string) => readFileSync(path, 'utf8');
function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (name === 'node_modules') return [];
    return statSync(p).isDirectory() ? tsFiles(p) : /\.(?:tsx?|m?js)$/.test(name) ? [p] : [];
  });
}

/**
 * The columns an UPDATE's SET list assigns: the text after SET up to its first FROM / WHERE / RETURNING at parenthesis
 * depth 0 (a sub-select's WHERE does not end it), split at depth-0 commas, each item's left of `=`. `${...}` counts as a
 * bracket, so an interpolated fragment's commas stay inside its item. SQL comments are dropped first.
 */
function setTargets(statement: string): string[] {
  const text = statement.replace(/--[^\n]*/g, '');
  const at = /\bSET\b/i.exec(text);
  if (!at) return [];
  const rest = text.slice(at.index + 3);
  const items: string[] = [];
  let depth = 0;
  let item = '';
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i]!;
    if (ch === '(' || ch === '{') depth += 1;
    if (ch === ')' || ch === '}') depth -= 1;
    // FROM ends it only as a clause: `x IS DISTINCT FROM y` is an expression inside an item (review round 2).
    if (depth === 0 && /\W/.test(rest[i - 1] ?? ' ') && /^(?:FROM|WHERE|RETURNING)\b/i.test(rest.slice(i))
      && !/\bDISTINCT\s*$/i.test(rest.slice(0, i))) break;
    if (depth === 0 && ch === ',') { items.push(item); item = ''; continue; }
    item += ch;
  }
  items.push(item);
  return items.map((x) => (x.split('=')[0] ?? '').trim()).filter(Boolean);
}

const MIGRATION = 'scripts/migrations/sql/1063_payroll_run_status_definers.sql';
const SERVICE = 'src/modules/accounting/services/payroll/';
// Each definer, the wrapper that calls it, and the services that call the wrapper.
const TRANSITIONS: Array<[string, string, string[]]> = [
  ['payroll_run_set_calculated', 'writeRunCalculated', ['payrollRunLock.ts']],
  ['payroll_run_approve', 'writeRunApproved', ['payrollApprovalService.ts']],
  ['payroll_run_reopen', 'writeRunReopened', ['payrollRunReopen.ts']],
  ['payroll_run_mark_paid', 'writeRunPaid', ['payrollRunMarkPaid.ts']],
  ['payroll_run_cancel_off_cycle', 'writeOffCycleCancelled', ['payrollRunCancel.ts']],
  ['payroll_run_reset_off_cycle_draft', 'writeOffCycleBackToDraft', ['payrollOffCycleAmount.ts']],
  ['payroll_run_delete_draft', 'deleteDraftRunHeader', ['payrollRunDelete.ts']],
  ['payroll_run_cancel_regular', 'deleteCancelledRegularRunHeader', ['payrollRunCancelRegular.ts']],
];

/** What `text` writes that only a 1063 definer may: SET status / approval_history, a DELETE, an INSERT of history. */
function withheldWrites(text: string, end = '`'): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(new RegExp(`UPDATE\\s+(?:public\\.)?payroll_run_headers\\b[^${end}]*`, 'gi'))) {
    const hit = setTargets(m[0]).find((t) => /^(?:\w+\.)?(?:status|approval_history)$/i.test(t));
    if (hit) found.push(`SET ${hit}`);
  }
  if (/DELETE\s+FROM\s+(?:public\.)?payroll_run_headers\b/i.test(text)) found.push('DELETE');
  if (new RegExp(`INSERT\\s+INTO\\s+(?:public\\.)?payroll_run_headers\\b[^${end}]*\\bapproval_history\\b`, 'i').test(text)) found.push('INSERT history');
  return found;
}

describe('pay run status writer census (AD1)', () => {
  const app = [...tsFiles('src'), ...tsFiles('pages')];

  it('no application statement sets status or approval_history on payroll_run_headers, or deletes a header', () => {
    const offenders = app.flatMap((file) => withheldWrites(source(file)).map((w) => `${file}: ${w}`));
    expect(offenders).toEqual([]);
  });

  it('the SET list ends at the top-level WHERE, not at a sub-select\'s (review M2)', () => {
    const stmt = `UPDATE payroll_run_headers h
       SET approved_taxed_employees = ARRAY(SELECT x FROM t WHERE t.run_id = h.id AND (a OR b)), status = 'x',
           updated_at = ${'${now}'} -- a comment, status = 'y'
      FROM (SELECT 1) c WHERE h.status = 'approved' RETURNING h.status`;
    expect(setTargets(stmt)).toEqual(['approved_taxed_employees', 'status', 'updated_at']);
  });

  it('a top-level IS DISTINCT FROM inside an item does not end the SET list (review round 2)', () => {
    const stmt = `UPDATE payroll_run_headers SET flagged = a IS DISTINCT FROM b, status = 'x', note = c is not distinct from d
      FROM (SELECT 1) c WHERE id = $1`;
    expect(setTargets(stmt)).toEqual(['flagged', 'status', 'note']);
  });

  it('the scan sees the header UPDATEs that remain (not vacuous)', () => {
    const seen = app.filter((f) => /UPDATE\s+(?:public\.)?payroll_run_headers\b/.test(source(f)));
    expect(seen.length).toBeGreaterThan(3);
  });

  it.each(TRANSITIONS)('%s: defined in 1063, wrapped once, called only by its service', (definer, wrapper, callers) => {
    expect(source(MIGRATION)).toContain(`CREATE OR REPLACE FUNCTION public.${definer}(`);
    const writes = source(`${SERVICE}payrollRunStatusWrites.ts`);
    expect(writes.match(new RegExp(`public\\.${definer}\\(`, 'g'))).toHaveLength(1);
    const callingFiles = app.filter((f) => !f.endsWith('payrollRunStatusWrites.ts') && new RegExp(`\\b${wrapper}\\(`).test(source(f)));
    expect(callingFiles.map((f) => f.replace(SERVICE, '')).sort()).toEqual([...callers].sort());
    expect(app.filter((f) => !f.endsWith('payrollRunStatusWrites.ts') && source(f).includes(`${definer}(`))).toEqual([]);
  });

  it('the caller check reads a legacy role as the app does: every legacy name the app maps to a write role is a manager there', () => {
    const writes = Object.entries(LEGACY_ROLE_MAP).filter(([, to]) => (DEFAULT_WRITE_ROLES as readonly string[]).includes(to)).map(([from]) => from);
    const mapped = /cu\.role::text IN \(([^)]*)\) THEN 'manager'/.exec(source(MIGRATION))?.[1]?.match(/'(\w+)'/g)?.map((q) => q.slice(1, -1));
    expect(writes.length).toBeGreaterThan(0);
    expect(mapped?.sort()).toEqual(writes.sort());
  });
});

const DEFINERS = TRANSITIONS.map(([definer]) => definer).sort();
// Scripts that write status itself: each runs as the database login it is given (an owner or migration_admin member,
// never app_user), so 1066 does not reach it. A new one is reviewed here first.
const SCRIPT_WRITERS: Record<string, string> = {
  'scripts/lib/demoReseed/payrollFinal.ts': 'Demo reseed (DEMO_RESEED_DATABASE_URL): reopens final runs before the wipe, finalises after',
  'scripts/seed-payroll-lines-apr-dec.ts': 'one-off Demo seed: resets a header to draft (DATABASE_URL login)',
};

/** The body each function has after every migration ran (comments dropped; a DROP FUNCTION forgets it). */
function latestFunctionBodies(): Map<string, string> {
  const latest = new Map<string, string>();
  const create = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([\w."]+)\s*\([\s\S]*?\$(\w*)\$([\s\S]*?)\$\2\$/gi;
  const name = (n: string) => n.replace(/"/g, '').replace(/^public\./, '');
  for (const file of loadMigrationFiles()) {
    const text = file.content.replace(/--[^\n]*/g, '');
    for (const m of text.matchAll(create)) latest.set(name(m[1]!), m[3]!);
    for (const m of text.matchAll(/DROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?([\w."]+)/gi)) latest.delete(name(m[1]!));
  }
  return latest;
}

describe('pay run status writer census (AD2, 1066)', () => {
  it('scripts/: only the listed scripts set status or approval_history, or delete a header', () => {
    const writers = tsFiles('scripts').filter((f) => !f.startsWith('scripts/migrations/') && withheldWrites(source(f)).length > 0);
    expect(writers.sort()).toEqual(Object.keys(SCRIPT_WRITERS).sort());
  });

  it('migrations: every function left defined that sets status or approval_history, or deletes a header, is a 1063 definer', () => {
    const bodies = latestFunctionBodies();
    const writers = [...bodies].filter(([, body]) => withheldWrites(body, ';').length > 0).map(([fn]) => fn).sort();
    expect(bodies.size).toBeGreaterThan(300); // the scan reads the migrations, not an empty list
    expect(writers).toEqual(DEFINERS);
  });

  it('the function scan sees a writer: a forged invoker function that deletes a header is caught', () => {
    expect(withheldWrites('BEGIN DELETE FROM public.payroll_run_headers WHERE id = p; END', ';')).toEqual(['DELETE']);
    expect(withheldWrites("BEGIN UPDATE payroll_run_headers h SET notes = 'x', status = 'draft' WHERE h.id = p; END", ';')).toEqual(['SET status']);
    expect(withheldWrites("BEGIN UPDATE payroll_run_headers SET notes = 'x' WHERE id = p; END", ';')).toEqual([]);
  });

  it('1066 revokes UPDATE and DELETE at table level and grants back no withheld column', () => {
    const mig = source('scripts/migrations/sql/1066_payroll_run_status_revoke_direct_writes.sql').replace(/--[^\n]*/g, '');
    expect(mig).toMatch(/REVOKE UPDATE, DELETE ON public\.payroll_run_headers FROM app_user;/);
    const allowed = /v_allowed pg_catalog\.text\[\] := ARRAY\[([^\]]*)\]/.exec(mig)?.[1]?.match(/'(\w+)'/g)?.map((q) => q.slice(1, -1)) ?? [];
    expect(allowed.length).toBeGreaterThan(40);
    expect(allowed.filter((c) => ['status', 'approval_history'].includes(c))).toEqual([]);
  });
});
