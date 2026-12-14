/**
 * What the company holds that a migration run touches, read through the request transaction's own connection (RLS applies,
 * and every query names the company). The runner reads it before the run (the plan refuses rows the database would refuse)
 * and after a live run; the difference is what the run did.
 */
import { sql } from '@/lib/neon';
import type { PoContent } from './sagePoContent';
import { readCheckPolicy } from '@/modules/accounting/services/budgets/budgetCheck';

/** An item of the company, deleted ones included (the item tool matches them and refuses them). Codes are unique case-sensitively. */
export interface ExistingItem {
  id: string;
  code: string;
  system: string | null;
  ref: string | null;
  deleted: boolean;
  itemType: string;
  inventoryTracked: boolean;
  isActive: boolean;
  /**
   * A hash of every column the item tool compares and of updated_at: it changes whenever the row is written, even back to an earlier state.
   * Timestamps go in as epoch seconds, so the hash does not depend on the session's TimeZone or DateStyle.
   */
  stateHash: string;
  /** The item has stock_movements rows: its type and tracking are no longer free to change. */
  hasMovements: boolean;
}

/** An item category of the company. The category tool matches by reference, code, then name (case-insensitively). */
export interface ExistingCategory {
  id: string;
  name: string;
  system: string | null;
  ref: string | null;
  isActive: boolean;
  /** Like an item's: every column the category tool compares plus updated_at (epoch seconds). */
  stateHash: string;
}

export interface Snapshot {
  /** external_ref of every live item the Sage migration owns. */
  itemRefs: Set<string>;
  /** external_ref -> total in cents of every Sage purchase order. */
  poTotals: Map<string, number>;
  /** external_ref -> a hash of the state of that Sage PO: every field the PO tool compares on a replay, its line items, and updated_at (epoch seconds). */
  poStates: Map<string, string>;
  /** external_ref -> how many lines of that Sage PO carry an item_id. */
  poLinkedLines: Map<string, number>;
  /** external_ref -> the supplier, delivery date, reference and lines of that Sage PO (compared by sagePoContent on a re-run). */
  poContent: Map<string, PoContent>;
  /**
   * Sage PO references the PO tool booked in this company whose PO row is gone (a person deleted it: only a draft can be deleted). The
   * record is the import's own `create` audit row (audit_log is append-only, and the row is written in the PO's own transaction, so a
   * rolled-back or dry-run batch leaves none). The plan never re-creates such a PO on a plain run: refused (`deleted_in_books`)
   * while Sage has it open, skipped and listed (`notRecreated`) once Sage has it Cancelled or Invoiced.
   */
  deletedPoRefs: Set<string>;
  /** Sage PO reference -> the po_numbers of the IsaFlow POs carrying it, for a reference more than one PO carries (nothing makes it unique). */
  duplicatePoRefs: Map<string, string[]>;
  stockMovements: number;
  items: ExistingItem[];
  categories: ExistingCategory[];
  /** The company's budget check policy (off | warn | block; warn when none is set), as the PO import reads it. */
  budgetPolicy: string;
  /** Suppliers of the company that are inactive (is_active false): a PO to one is refused. */
  inactiveSuppliers: Set<string>;
  /** supplier uuid -> the Sage reference it carries (live suppliers; none carrying one are absent). */
  supplierSageRefs: Map<string, string>;
  /** po_number -> the external reference the PO carries (null: none). Numbers are unique per company, case-sensitively. */
  poNumbers: Map<string, { system: string | null; ref: string | null }>;
}

/** Sage PO references carried by more than one PO of the company (the maps keyed by reference would keep a random one of them). */
function duplicateRefs(pos: Array<{ po_number: string; external_system: string | null; external_ref: string | null }>): Map<string, string[]> {
  const byRef = new Map<string, string[]>();
  for (const r of pos) if (r.external_system === 'sage' && r.external_ref !== null) byRef.set(String(r.external_ref), [...(byRef.get(String(r.external_ref)) ?? []), r.po_number]);
  return new Map([...byRef].filter(([, numbers]) => numbers.length > 1));
}

export async function readSnapshot(companyId: string): Promise<Snapshot> {
  const items = (await sql`
    SELECT i.id::TEXT AS id, i.code, i.external_system, i.external_ref, (i.deleted_at IS NOT NULL) AS deleted, i.item_type, i.inventory_tracked, i.is_active,
           md5(row(i.code, i.description, i.item_type, i.unit, i.category_id, i.cost_price, i.selling_price_excl, i.vat_on_sales, i.vat_on_purchases,
                   i.sales_account_id, i.purchases_account_id, i.inventory_tracked, i.is_active, i.notes, i.external_system, i.external_ref,
                   i.external_document_number, extract(epoch FROM i.deleted_at), extract(epoch FROM i.updated_at))::TEXT) AS state_hash,
           EXISTS (SELECT 1 FROM stock_movements m WHERE m.company_id = i.company_id AND m.item_id = i.id) AS has_movements
      FROM items i WHERE i.company_id = ${companyId}::UUID
  `) as Array<{ id: string; code: string; external_system: string | null; external_ref: string | null; deleted: boolean; item_type: string; inventory_tracked: boolean; is_active: boolean; state_hash: string; has_movements: boolean }>;
  // PO and supplier reference lookups of the tools are case-insensitive (lower(external_system)), so they are read the same way here.
  const pos = (await sql`
    SELECT po_number, lower(external_system) AS external_system, external_ref, round(total * 100)::BIGINT AS cents FROM purchase_orders
    WHERE company_id = ${companyId}::UUID
  `) as Array<{ po_number: string; external_system: string | null; external_ref: string | null; cents: string | number }>;
  const categories = (await sql`
    SELECT id::TEXT AS id, name, external_system, external_ref, is_active,
           md5(row(name, description, code, is_active, external_system, external_ref, extract(epoch FROM updated_at))::TEXT) AS state_hash
      FROM item_categories WHERE company_id = ${companyId}::UUID
  `) as Array<{ id: string; name: string; external_system: string | null; external_ref: string | null; is_active: boolean; state_hash: string }>;
  const suppliers = (await sql`
    SELECT id::TEXT AS id, external_ref FROM suppliers
    WHERE company_id = ${companyId}::UUID AND lower(external_system) = 'sage' AND external_ref IS NOT NULL AND deleted_at IS NULL
  `) as Array<{ id: string; external_ref: string }>;
  const inactive = (await sql`SELECT id::TEXT AS id FROM suppliers WHERE company_id = ${companyId}::UUID AND is_active = false AND deleted_at IS NULL`) as Array<{ id: string }>;
  const linked = (await sql`
    SELECT o.external_ref, count(p.id) FILTER (WHERE p.item_id IS NOT NULL)::INT AS n
      FROM purchase_orders o LEFT JOIN po_items p ON p.purchase_order_id = o.id
     WHERE o.company_id = ${companyId}::UUID AND lower(o.external_system) = 'sage' AND o.external_ref IS NOT NULL GROUP BY o.external_ref
  `) as Array<{ external_ref: string; n: number }>;
  const states = (await sql`
    SELECT o.external_ref,
           md5(row(o.po_number, o.order_date, o.status, o.subtotal, o.tax_amount, o.total, o.supplier_id, extract(epoch FROM o.updated_at),
                   (SELECT string_agg(coalesce(p.item_id::TEXT, '-'), ',' ORDER BY p.sort_order, p.id) FROM po_items p WHERE p.purchase_order_id = o.id))::TEXT) AS state_hash
      FROM purchase_orders o
     WHERE o.company_id = ${companyId}::UUID AND lower(o.external_system) = 'sage' AND o.external_ref IS NOT NULL
  `) as Array<{ external_ref: string; state_hash: string }>;
  // The WHOLE rows (to_jsonb): sagePoContent compares the columns it lists, and its list is checked against information_schema.
  const contents = (await sql`
    SELECT o.external_ref, to_jsonb(o) AS header,
           (SELECT x.name FROM suppliers x WHERE x.id = o.supplier_id AND x.company_id = o.company_id) AS supplier_name,
           (SELECT x.deleted_at IS NOT NULL FROM suppliers x WHERE x.id = o.supplier_id AND x.company_id = o.company_id) AS supplier_deleted,
           coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.sort_order, p.id) FROM po_items p WHERE p.purchase_order_id = o.id), '[]'::jsonb) AS lines
      FROM purchase_orders o
     WHERE o.company_id = ${companyId}::UUID AND lower(o.external_system) = 'sage' AND o.external_ref IS NOT NULL
  `) as Array<{ external_ref: string; header: Record<string, unknown>; supplier_name: string | null; supplier_deleted: boolean | null; lines: Array<Record<string, unknown>> }>;
  const gone = (await sql`
    SELECT DISTINCT a.changes->'metadata'->>'externalRef' AS external_ref
      FROM audit_log a
     WHERE a.company_id = ${companyId}::UUID AND a.entity_type = 'purchase_order' AND a.action = 'create'
       AND lower(a.changes->'metadata'->>'externalSystem') = 'sage' AND a.changes->'metadata'->>'externalRef' IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM purchase_orders o WHERE o.id = a.entity_id AND o.company_id = a.company_id)
  `) as Array<{ external_ref: string }>;
  const stock = (await sql`SELECT count(*)::INT AS n FROM stock_movements WHERE company_id = ${companyId}::UUID`) as Array<{ n: number }>;
  const existing = items.map((r): ExistingItem => ({
    // The item and category tools compare external_system EXACTLY (case-sensitive 'sage'): a row stored as 'Sage' is not theirs, nor ours.
    id: String(r.id), code: r.code, system: r.external_system,
    ref: r.external_ref === null ? null : String(r.external_ref), deleted: r.deleted === true,
    itemType: String(r.item_type), inventoryTracked: r.inventory_tracked === true, isActive: r.is_active !== false, stateHash: String(r.state_hash), hasMovements: r.has_movements === true,
  }));
  return {
    itemRefs: new Set(existing.filter((i) => i.system === 'sage' && i.ref !== null && !i.deleted).map((i) => i.ref!)),
    poTotals: new Map(pos.filter((r) => r.external_system === 'sage' && r.external_ref !== null).map((r) => [String(r.external_ref), Number(r.cents)])),
    poStates: new Map(states.map((r) => [String(r.external_ref), String(r.state_hash)])),
    poLinkedLines: new Map(linked.map((r) => [String(r.external_ref), Number(r.n)])),
    poContent: new Map(contents.map((r) => [String(r.external_ref), {
      header: r.header, lines: r.lines, supplierName: r.supplier_name, supplierDeleted: r.supplier_deleted === true,
    }])),
    deletedPoRefs: new Set(gone.map((r) => String(r.external_ref))),
    duplicatePoRefs: duplicateRefs(pos),
    stockMovements: Number(stock[0]?.n ?? 0),
    items: existing,
    budgetPolicy: await readCheckPolicy(companyId),
    inactiveSuppliers: new Set(inactive.map((r) => String(r.id))),
    categories: categories.map((c) => ({ id: String(c.id), name: c.name, system: c.external_system, ref: c.external_ref === null ? null : String(c.external_ref),
      isActive: c.is_active !== false, stateHash: String(c.state_hash) })),
    supplierSageRefs: new Map(suppliers.map((r) => [String(r.id), String(r.external_ref)])),
    poNumbers: new Map(pos.map((r) => [String(r.po_number), { system: r.external_system, ref: r.external_ref === null ? null : String(r.external_ref) }])),
  };
}
