import { describe, it, expect } from 'vitest';
import { enforceTenantScope } from '@/modules/accounting/services/core/nlQueryScopeGuard';

const CID = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

describe('enforceTenantScope — rejects cross-tenant bypasses', () => {
  it('rejects the OR-smuggling bypass (the pentest CRITICAL)', () => {
    const sql = `SELECT name FROM customers WHERE company_id = '${CID}' OR company_id <> '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects a self cross-join to an unscoped alias', () => {
    const sql = `SELECT c2.email FROM customers c1 JOIN customers c2 ON 1=1 WHERE c1.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects a child table cross-joined (ON 1=1) to a scoped parent', () => {
    const sql = `SELECT cii.description FROM customer_invoices ci JOIN customer_invoice_items cii ON 1=1 WHERE ci.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects a join to an unscoped alias on a shared-value column (is_active)', () => {
    const sql = `SELECT c2.email FROM customers c1 JOIN customers c2 ON c1.is_active = c2.is_active WHERE c1.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects a join to an unscoped alias on a name column', () => {
    const sql = `SELECT c2.email FROM customers c1 JOIN customers c2 ON c1.name = c2.name WHERE c1.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects a cross-table join on a non-FK shared column (total_amount)', () => {
    const sql = `SELECT si.invoice_number FROM customer_invoices ci JOIN supplier_invoices si ON ci.total_amount = si.total_amount WHERE ci.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects a LEFT JOIN with the seed in the ON clause (outer join preserves unscoped rows)', () => {
    const sql = `SELECT ci.invoice_number, ci.total_amount FROM customer_invoices ci LEFT JOIN customers c ON c.id = ci.customer_id AND c.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects a RIGHT JOIN that preserves an unscoped side', () => {
    const sql = `SELECT ci.invoice_number FROM customers c RIGHT JOIN customer_invoices ci ON ci.customer_id = c.id WHERE c.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects a child table whose FK link cannot be verified (payslips)', () => {
    const sql = `SELECT p.net_pay FROM employees e JOIN payslips p ON p.employee_id = e.id WHERE e.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects an unscoped scalar subquery leak', () => {
    const sql = `SELECT (SELECT string_agg(email, ',') FROM customers) AS x FROM currencies`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects an unscoped derived table', () => {
    const sql = `SELECT * FROM (SELECT email FROM customers) sub`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it("rejects a query scoped to a DIFFERENT company's id", () => {
    const sql = `SELECT name FROM customers WHERE company_id = '${OTHER}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects a query with no company scope at all', () => {
    const sql = `SELECT name FROM customers`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects when scope is only in an OR branch', () => {
    const sql = `SELECT name FROM customers WHERE status = 'active' OR company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects CTE-name shadowing of a real table in a nested subquery', () => {
    const sql = `SELECT c.id, c.name, c.company_id FROM customers c WHERE 1 = (SELECT 1 FROM (WITH customers AS (SELECT 1 AS n) SELECT n FROM customers) q LIMIT 1)`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects a CTE that reuses a real allowlisted table name (defence in depth)', () => {
    const sql = `WITH customers AS (SELECT 1 AS n) SELECT n FROM customers`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects a join that abuses company_id as if it were an FK column', () => {
    const sql = `SELECT bcr.id FROM gl_accounts ga JOIN bank_categorisation_rules bcr ON bcr.company_id = ga.id WHERE ga.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('fails closed on unparseable SQL', () => {
    expect(enforceTenantScope('SELECT FROM WHERE lol', CID).ok).toBe(false);
  });

  it('rejects a set-returning function in FROM (non-table/non-subquery entry)', () => {
    const sql = `SELECT n FROM unnest(ARRAY[1,2,3]) AS t(n)`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects a comma-join to an unscoped table', () => {
    const sql = `SELECT s.name FROM customers c, suppliers s WHERE c.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('rejects a company_id IN (...) list (only equality to caller id is a seed)', () => {
    const sql = `SELECT name FROM customers WHERE company_id IN ('${CID}', '${OTHER}')`;
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });
});

describe('enforceTenantScope — allows correctly-scoped queries', () => {
  it('allows a simple scoped select', () => {
    const sql = `SELECT name FROM customers WHERE company_id = '${CID}' LIMIT 100`;
    expect(enforceTenantScope(sql, CID).ok).toBe(true);
  });

  it('allows a parent-child join scoped via a real FK->PK edge', () => {
    const sql = `SELECT cii.description FROM customer_invoices ci JOIN customer_invoice_items cii ON cii.invoice_id = ci.id WHERE ci.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(true);
  });

  it('allows a parent->child join when every alias is seeded (customers, invoices via an id-only FK)', () => {
    const sql = `SELECT ci.total_amount FROM customers c JOIN customer_invoices ci ON ci.customer_id = c.id WHERE c.company_id = '${CID}' AND ci.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(true);
  });

  it('allows an aggregate with extra AND filters', () => {
    const sql = `SELECT SUM(total_amount) FROM customer_invoices WHERE company_id = '${CID}' AND status = 'paid'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(true);
  });

  it('allows a two-table join with both aliases seeded', () => {
    const sql = `SELECT i.invoice_number, c.name FROM customer_invoices i JOIN customers c ON c.id = i.customer_id WHERE i.company_id = '${CID}' AND c.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(true);
  });

  it('allows a scoped CTE consumed by the outer select', () => {
    const sql = `WITH t AS (SELECT id, total_amount FROM customer_invoices WHERE company_id = '${CID}') SELECT SUM(total_amount) FROM t`;
    expect(enforceTenantScope(sql, CID).ok).toBe(true);
  });

  it('allows a comma-join tied by a real FK in WHERE when both aliases are seeded', () => {
    const sql = `SELECT ci.total_amount, c.name FROM customer_invoices ci, customers c WHERE ci.customer_id = c.id AND ci.company_id = '${CID}' AND c.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(true);
  });
});

describe('R-009 global reference tables do not propagate scope', () => {
  const own = '11111111-1111-1111-1111-111111111111';
  it('rejects a join back through asset_categories to another tenant assets', () => {
    const sql = `SELECT a2.company_id, a2.name FROM assets a1 JOIN asset_categories ac ON a1.category_id = ac.id JOIN assets a2 ON a2.category_id = ac.id WHERE a1.company_id = '${own}'`;
    expect(enforceTenantScope(sql, own).ok).toBe(false);
  });
  it('rejects reaching gl_accounts through asset_categories', () => {
    const sql = `SELECT g.account_name FROM assets a JOIN asset_categories ac ON a.category_id = ac.id JOIN gl_accounts g ON ac.gl_asset_account_id = g.id WHERE a.company_id = '${own}'`;
    expect(enforceTenantScope(sql, own).ok).toBe(false);
  });
  it('rejects leave_applications joined back through leave_types', () => {
    const sql = `SELECT la2.employee_id FROM leave_applications la1 JOIN leave_types lt ON la1.leave_type_id = lt.id JOIN leave_applications la2 ON la2.leave_type_id = lt.id WHERE la1.company_id = '${own}'`;
    expect(enforceTenantScope(sql, own).ok).toBe(false);
  });
  it('still allows a tenant-scoped parent to reach its company-less child rows', () => {
    const sql = `SELECT ci.invoice_number, cii.description FROM customer_invoices ci JOIN customer_invoice_items cii ON cii.invoice_id = ci.id WHERE ci.company_id = '${own}'`;
    expect(enforceTenantScope(sql, own).ok).toBe(true);
  });
});

// A child table with no company_id has no RLS either, so this guard is the only thing scoping it.
describe('a company_id predicate that does not bind to the child table', () => {
  const rejected: Array<[string, string]> = [
    ['resolves to the OUTER query in a correlated subquery',
      `SELECT (SELECT COUNT(*) FROM customer_invoice_items WHERE company_id = '${CID}') AS n FROM customer_invoices ci WHERE ci.company_id = '${CID}' LIMIT 1`],
    ['resolves to a CTE in the same FROM',
      `WITH c AS (SELECT company_id FROM customers WHERE company_id = '${CID}' LIMIT 1) SELECT COUNT(*) FROM customer_invoice_items, c WHERE company_id = '${CID}'`],
    ['resolves to a derived table in the same FROM',
      `SELECT COUNT(*) FROM customer_invoice_items, (SELECT company_id FROM customers WHERE company_id = '${CID}' LIMIT 1) d WHERE company_id = '${CID}'`],
    ['names an alias that differs from the child\'s only by quoted case',
      `SELECT COUNT(*) FROM customer_invoice_items "C", customers c WHERE c.company_id = '${CID}'`],
    ['names a CTE alias that differs from a tenant table\'s only by quoted case',
      `WITH t AS (SELECT company_id FROM customers WHERE company_id = '${CID}') SELECT "C".name FROM t c, suppliers "C" WHERE c.company_id = '${CID}'`],
  ];
  it.each(rejected)('rejects one that %s', (_why, sql) => {
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it.each([
    ['a quoted "COMPANY_ID" that a derived table supplies',
      `SELECT name FROM customers, (SELECT '${CID}' AS "COMPANY_ID") d WHERE "COMPANY_ID" = '${CID}'`],
    ['a quoted "COMPANY_ID" that a CTE supplies',
      `WITH d AS (SELECT '${CID}' AS "COMPANY_ID") SELECT name FROM customers, d WHERE "COMPANY_ID" = '${CID}'`],
    ['a table column list that renames another column to company_id',
      `SELECT x.name FROM customers x(a, company_id) WHERE x.company_id = '${CID}'`],
    ['table column lists that rename shared values to the join keys',
      `SELECT it.description FROM customer_invoices ci JOIN customer_invoice_items it(a, b, description, invoice_id) ON it.invoice_id = ci.id WHERE ci.company_id = '${CID}'`],
  ])('rejects %s', (_why, sql) => {
    expect(enforceTenantScope(sql, CID).ok).toBe(false);
  });

  it('still allows upper-case unquoted column names, which PostgreSQL folds', () => {
    const sql = `SELECT ci.TOTAL_AMOUNT FROM customer_invoices ci JOIN customer_invoice_items it ON it.INVOICE_ID = ci.ID WHERE ci.COMPANY_ID = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(true);
  });

  it('still allows a correlated subquery that seeds a table having its own company_id', () => {
    const sql = `SELECT c.name, (SELECT COUNT(*) FROM customer_invoices WHERE company_id = '${CID}') AS n FROM customers c WHERE c.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(true);
  });

  it('still allows mixed-case unquoted aliases, which PostgreSQL folds', () => {
    const sql = `SELECT CI.total_amount FROM customer_invoices CI JOIN customer_invoice_items Cii ON cii.invoice_id = ci.id WHERE Ci.company_id = '${CID}'`;
    expect(enforceTenantScope(sql, CID).ok).toBe(true);
  });
});
