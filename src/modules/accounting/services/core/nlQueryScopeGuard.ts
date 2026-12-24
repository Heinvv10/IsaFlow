/**
 * NL Query Tenant-Scope Guard
 *
 * Defence against cross-tenant data leakage from LLM-generated SQL. The original
 * check was a substring regex asserting `company_id = '<id>'` appeared *somewhere*
 * in the query — bypassable with an OR branch
 * (`WHERE company_id = 'own' OR company_id <> 'own'`) or a cross-join to an
 * unscoped alias (`FROM customers c1 JOIN customers c2 ON 1=1`).
 *
 * This guard parses the SQL to an AST and enforces, for EVERY select node
 * (top-level, subqueries, CTE bodies) independently:
 *   1. No OR operator anywhere in a WHERE clause or JOIN ON condition — so a
 *      scope predicate can never be disjoined away, and the remaining boolean
 *      tree is a pure conjunction we can flatten.
 *   2. A "seed" exists: some alias carries an AND-ed equality
 *      `alias.company_id = '<callerCompanyId>'` matching the caller's own id
 *      exactly. A NO_COMPANY_TABLES alias is never a seed: it has no such column, so an
 *      unqualified one binds to an OUTER query, CTE or derived table and scopes nothing.
 *   3. Every base table referenced by that select is reachable from a seed via
 *      the join graph — where an edge is added ONLY for a predicate `A.x = B.y`
 *      that matches a real foreign-key→primary-key relationship (see FK_PAIRS).
 *      Referential integrity to a company-scoped row keeps the join in-tenant;
 *      an arbitrary equijoin on a shared-value column (`is_active`, `name`,
 *      `total_amount`) is NOT an FK, builds no edge, and is rejected.
 *
 * Fails closed: any parse error or AST shape we cannot analyse is rejected.
 * Conservative by design — it may reject some benign queries (degrading the AI
 * feature to "please rephrase"), which is the correct trade-off for a
 * cross-tenant financial-data boundary.
 *
 * FK_PAIRS is generated from the live schema (see the SQL in the PR); regenerate
 * when foreign keys among the NL-query allowlisted tables change. Tables/edges
 * absent here are simply unreachable → their queries are rejected, never leaked.
 */
import { parse, type Statement } from 'pgsql-ast-parser';
import { ALLOWED_TABLES } from './nlQueryValidationService';
import { FK_PAIRS, NO_COMPANY_TABLES, edgeNeedsBothSeeds } from './nlQueryFkPairs';

export interface ScopeResult {
  ok: boolean;
  reason?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Node = any;

const fail = (reason: string): ScopeResult => ({ ok: false, reason });

function fkKey(tableA: string, colA: string, tableB: string, colB: string): string {
  const a = `${tableA}.${colA}`;
  const b = `${tableB}.${colB}`;
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/** Unwrap a value expression through casts to reach an underlying string literal. */
function stringLiteralValue(expr: Node): string | null {
  let e = expr;
  while (e && e.type === 'cast') e = e.operand;
  if (e && e.type === 'string' && typeof e.value === 'string') return e.value;
  return null;
}

/** A column reference like `alias.col`, or unqualified `col`. Case is kept: the parser folds unquoted names as PostgreSQL does, and "C" is not c. */
function columnRef(expr: Node): { table: string | null; column: string } | null {
  if (expr && expr.type === 'ref' && typeof expr.name === 'string') {
    return { table: expr.table?.name ? String(expr.table.name) : null, column: expr.name };
  }
  return null;
}

/** True if an OR operator appears anywhere in the node tree. */
function containsOr(node: Node): boolean {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'binary' && node.op === 'OR') return true;
  for (const key of Object.keys(node)) {
    const v = node[key];
    if (Array.isArray(v)) {
      if (v.some((x) => containsOr(x))) return true;
    } else if (v && typeof v === 'object') {
      if (containsOr(v)) return true;
    }
  }
  return false;
}

/** Flatten an AND-tree into conjuncts. Returns false if any OR is present. */
function flattenConjuncts(expr: Node, out: Node[]): boolean {
  if (!expr) return true;
  if (expr.type === 'binary' && expr.op === 'OR') return false;
  if (expr.type === 'binary' && expr.op === 'AND') {
    return flattenConjuncts(expr.left, out) && flattenConjuncts(expr.right, out);
  }
  if (containsOr(expr)) return false;
  out.push(expr);
  return true;
}

/** Validate a single select node's tenant scoping. */
function validateSelect(sel: Node, companyId: string, cteNames: Set<string>): ScopeResult {
  const from = sel.from;
  if (!from || !Array.isArray(from)) return { ok: true }; // e.g. SELECT 1 — no table

  // alias -> real table name, for base tables only. Derived tables / functions /
  // CTE refs are validated elsewhere (their inner selects are walked) and are
  // treated as safe sources here.
  const aliasTable = new Map<string, string>();
  for (const entry of from) {
    if (!entry || typeof entry !== 'object') return fail('unrecognised FROM entry');
    // 'table'     -> a real base table; must be tenant-scoped below.
    // 'statement' -> a derived subquery / VALUES; its inner select (if any) is
    //                validated independently by walk(), and VALUES reads no table.
    // Anything else (e.g. 'call' — a set-returning function like unnest()) is
    // NOT validated by walk and would be exempt from scoping, so reject it
    // rather than trust the upstream allowlist to keep it out. Fail closed.
    if (entry.type === 'statement') continue;
    if (entry.type !== 'table') return fail(`unsupported FROM entry type '${entry.type}'`);
    const tableName = String(entry.name?.name ?? '').toLowerCase();
    const alias = String(entry.name?.alias ?? entry.name?.name ?? '');
    if (cteNames.has(tableName)) continue; // CTE ref — validated in its body
    if (!tableName) return fail('unnamed table');
    // `customers c(id, company_id)` renames columns by position, so no predicate on them can be trusted.
    if (entry.name.columnNames?.length) return fail('column aliases on a table are not permitted');
    aliasTable.set(alias, tableName);
  }
  if (aliasTable.size === 0) return { ok: true };

  // Only INNER joins are sound: an outer join (LEFT/RIGHT/FULL) preserves the
  // rows of one side regardless of the ON predicate, so a seed or FK edge in the
  // ON does not actually filter the preserved side to the tenant. A CROSS join
  // has no ON at all. Reject anything that is not a plain INNER JOIN.
  //
  // Two join forms carry no `.join.type` and so pass this check by construction,
  // but are still safe via the reachability requirement below:
  //   - comma joins (`FROM a, b`): the extra table has no ON predicate, builds no
  //     FK edge, and is rejected as unreachable unless it is independently seeded.
  //   - `JOIN ... USING (col)`: the parser emits type 'INNER JOIN' but no `on`
  //     node, so USING derives no FK edge; the joined alias is rejected as
  //     unreachable (a deliberate, conservative false-reject, not a leak).
  for (const entry of from) {
    const jt = entry?.join?.type;
    if (jt && jt !== 'INNER JOIN') {
      return fail(`join type '${jt}' is not permitted`);
    }
  }

  // All boolean conditions: WHERE + every INNER JOIN ON. Any OR => reject.
  const conjuncts: Node[] = [];
  if (sel.where && !flattenConjuncts(sel.where, conjuncts)) {
    return fail('OR in WHERE clause is not permitted');
  }
  for (const entry of from) {
    const on = entry?.join?.on;
    if (on && !flattenConjuncts(on, conjuncts)) {
      return fail('OR in JOIN ON is not permitted');
    }
  }

  const onlyAlias = aliasTable.size === 1 ? [...aliasTable.keys()][0]! : null;
  const seeds = new Set<string>();
  const seed = (a: string | null) => { if (a && aliasTable.has(a) && !NO_COMPANY_TABLES.has(aliasTable.get(a)!)) seeds.add(a); };
  const edges = new Map<string, Set<string>>();
  // Edges over an id-only FK (edgeNeedsBothSeeds): kept only if BOTH aliases are seeded, decided after the seeds are known.
  const seedBothEdges: Array<[string, string]> = [];
  const addEdge = (a: string, b: string) => {
    if (!edges.has(a)) edges.set(a, new Set());
    if (!edges.has(b)) edges.set(b, new Set());
    edges.get(a)!.add(b);
    edges.get(b)!.add(a);
  };

  for (const c of conjuncts) {
    if (!c || c.type !== 'binary' || c.op !== '=') continue;
    const left = columnRef(c.left);
    const right = columnRef(c.right);

    // Seed: company_id = '<callerId>'
    if (left && left.column === 'company_id' && stringLiteralValue(c.right) === companyId) seed(left.table ?? onlyAlias);
    if (right && right.column === 'company_id' && stringLiteralValue(c.left) === companyId) seed(right.table ?? onlyAlias);

    // FK edge: both sides qualified, and the (table,col) pair is a real FK→PK.
    if (left && right && left.table && right.table) {
      const tl = aliasTable.get(left.table);
      const tr = aliasTable.get(right.table);
      const key = tl && tr ? fkKey(tl, left.column, tr, right.column) : null;
      if (key && FK_PAIRS.has(key)) {
        if (edgeNeedsBothSeeds(key, tl!, tr!)) seedBothEdges.push([left.table, right.table]);
        else addEdge(left.table, right.table);
      }
    }
  }

  if (seeds.size === 0) return fail('no company_id scope bound to the caller company');
  for (const [a, b] of seedBothEdges) if (seeds.has(a) && seeds.has(b)) addEdge(a, b);

  // Reachability from seeds over FK edges.
  const reached = new Set<string>(seeds);
  const queue = [...seeds];
  while (queue.length) {
    const cur = queue.shift()!;
    // A table without company_id (global reference or child row) may be reached
    // from a tenant-scoped table but must not propagate scope onward: a global
    // row is shared by every tenant, so assets -> asset_categories -> assets
    // would reach another company's rows.
    if (NO_COMPANY_TABLES.has(aliasTable.get(cur) ?? '')) continue;
    for (const nb of edges.get(cur) ?? []) {
      if (!reached.has(nb)) {
        reached.add(nb);
        queue.push(nb);
      }
    }
  }

  for (const alias of aliasTable.keys()) {
    if (!reached.has(alias)) return fail(`table alias '${alias}' is not tenant-scoped`);
  }
  return { ok: true };
}

/**
 * Recursively validate every select node, threading the set of CTE names that
 * are LEXICALLY in scope. A CTE name is a safe FROM source only for selects
 * within the WITH that defines it — NOT globally. (A global set let a CTE named
 * after a real table, defined in a nested subquery, shadow the outer real table
 * and skip its scope check — a cross-tenant read.)
 */
function walk(node: Node, companyId: string, inScope: Set<string>): ScopeResult {
  if (Array.isArray(node)) {
    for (const x of node) {
      const r = walk(x, companyId, inScope);
      if (!r.ok) return r;
    }
    return { ok: true };
  }
  if (!node || typeof node !== 'object') return { ok: true };

  if (node.type === 'with') {
    const names = new Set(inScope);
    if (Array.isArray(node.bind)) {
      for (const b of node.bind) {
        const name = b?.alias?.name ? String(b.alias.name).toLowerCase() : null;
        if (name) {
          // Defence in depth: a CTE may not reuse a real allowlisted table name.
          if (ALLOWED_TABLES.has(name)) return fail(`CTE '${name}' shadows a real table`);
          names.add(name);
        }
      }
      for (const b of node.bind) {
        const r = walk(b?.statement, companyId, names);
        if (!r.ok) return r;
      }
    }
    return walk(node.in, companyId, names);
  }

  if (node.type === 'select') {
    const r = validateSelect(node, companyId, inScope);
    if (!r.ok) return r;
    // Recurse into nested expressions (subqueries in columns/where/from) with
    // the same scope; a nested WITH extends scope for its own subtree.
    for (const key of Object.keys(node)) {
      const child = walk(node[key], companyId, inScope);
      if (!child.ok) return child;
    }
    return { ok: true };
  }

  for (const key of Object.keys(node)) {
    const r = walk(node[key], companyId, inScope);
    if (!r.ok) return r;
  }
  return { ok: true };
}

/**
 * Enforce that `sql` can only read the caller's own tenant data.
 * Returns { ok: true } only if every select node is provably tenant-scoped.
 */
export function enforceTenantScope(sql: string, companyId: string): ScopeResult {
  if (!companyId) return fail('missing company id');

  let statements: Statement[];
  try {
    statements = parse(sql);
  } catch {
    return fail('unparseable SQL');
  }
  if (statements.length !== 1) return fail('exactly one statement is required');

  const top = statements[0] as Node;
  if (top.type !== 'select' && top.type !== 'with') {
    return fail('only SELECT / WITH queries are permitted');
  }

  return walk(top, companyId, new Set<string>());
}
