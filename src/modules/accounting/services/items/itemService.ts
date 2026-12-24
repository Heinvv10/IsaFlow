/**
 * Item Service — CRUD for inventory / service items
 * All queries are scoped to company_id for multi-tenant safety.
 */

import { sql, type DbRow } from '@/lib/neon';
import { log } from '@/lib/logger';
import { ITEM_CODE_SEED, takeCompanyNumberLock } from '@/modules/accounting/services/core/numberLock';
import { ITEM_CODE_WHITESPACE } from './itemCodeWhitespace';
import { assertItemStockEdit } from './itemStockGuards';
import { clearFromItemsApi } from './typedQuantityClear';
type Row = DbRow;

export interface ItemFilters {
  q?: string;
  type?: 'physical' | 'service';
  active?: 'true' | 'false';
  category_id?: string;
  /** Rows to return, 1-500 (default 500). The pickers ask for a short page. */
  limit?: number;
}

export interface CreateItemInput {
  code?: string;
  description: string;
  item_type?: string;
  category_id?: string | null;
  is_active?: boolean;
  unit?: string;
  cost_price?: number;
  selling_price_excl?: number;
  selling_price_incl?: number;
  gp_percent?: number;
  vat_on_sales?: string;
  vat_on_purchases?: string;
  sales_account_id?: string | null;
  purchases_account_id?: string | null;
  opening_qty?: number;
  opening_cost?: number;
  opening_date?: string | null;
  notes?: string | null;
  image_url?: string | null;
}

export interface UpdateItemInput {
  id: string;
  code?: string;
  description?: string;
  item_type?: string;
  category_id?: string;
  is_active?: boolean;
  unit?: string;
  cost_price?: number;
  selling_price_excl?: number;
  selling_price_incl?: number;
  gp_percent?: number;
  vat_on_sales?: string;
  vat_on_purchases?: string;
  sales_account_id?: string;
  purchases_account_id?: string;
  opening_qty?: number;
  opening_cost?: number;
  opening_date?: string;
  current_qty?: number;
  clear_typed_quantity?: { quantity: string; userId: string }; // the quantity typed by hand to clear, and who asks
  notes?: string;
  image_url?: string;
}

// ── Queries ───────────────────────────────────────────────────────────────────

export async function getItem(companyId: string, itemId: string): Promise<Row | null> {
  const rows = await sql`
    SELECT i.*, ic.name AS category_name
    FROM items i
    LEFT JOIN item_categories ic ON i.category_id = ic.id
    WHERE i.id = ${itemId} AND i.company_id = ${companyId}
    LIMIT 1
  ` as Row[];
  return rows[0] ?? null;
}

const MAX_ITEM_LIST = 500;

/** A user's search text as an ILIKE contains-pattern in which %, _ and \ match literally (backslash is ILIKE's default escape). */
function containsPattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

export async function listItems(companyId: string, filters: ItemFilters = {}): Promise<Row[]> {
  const { q, type, active, category_id } = filters;
  const limit = Number.isFinite(filters.limit) && (filters.limit as number) >= 1 ? Math.min(Math.floor(filters.limit as number), MAX_ITEM_LIST) : MAX_ITEM_LIST;

  // Validate and build safe extra conditions (all values are validated before use)
  const extraParts: string[] = [];

  if (type === 'physical' || type === 'service') {
    // type is a validated enum — safe to embed
    extraParts.push(`AND i.item_type = '${type}'`);
  }

  if (active === 'true') {
    extraParts.push('AND i.is_active = true');
  } else if (active === 'false') {
    extraParts.push('AND i.is_active = false');
  }

  const extraSql = extraParts.join(' ');

  // Branch on the two parameterised filter dimensions (search term + category_id)
  // using sql.unsafe only for pre-validated, non-user-interpolated fragments.
  if (q && category_id) {
    const term = containsPattern(q);
    return sql`
      SELECT i.*, ic.name AS category_name
      FROM items i LEFT JOIN item_categories ic ON i.category_id = ic.id
      WHERE i.company_id = ${companyId}
        AND i.deleted_at IS NULL
        AND (i.code ILIKE ${term} OR i.description ILIKE ${term})
        AND i.category_id = ${category_id}::UUID
        ${sql.unsafe(extraSql)}
      ORDER BY i.code ASC LIMIT ${limit}
    ` as Promise<Row[]>;
  }

  if (q) {
    const term = containsPattern(q);
    return sql`
      SELECT i.*, ic.name AS category_name
      FROM items i LEFT JOIN item_categories ic ON i.category_id = ic.id
      WHERE i.company_id = ${companyId}
        AND i.deleted_at IS NULL
        AND (i.code ILIKE ${term} OR i.description ILIKE ${term})
        ${sql.unsafe(extraSql)}
      ORDER BY i.code ASC LIMIT ${limit}
    ` as Promise<Row[]>;
  }

  if (category_id) {
    return sql`
      SELECT i.*, ic.name AS category_name
      FROM items i LEFT JOIN item_categories ic ON i.category_id = ic.id
      WHERE i.company_id = ${companyId}
        AND i.deleted_at IS NULL
        AND i.category_id = ${category_id}::UUID
        ${sql.unsafe(extraSql)}
      ORDER BY i.code ASC LIMIT ${limit}
    ` as Promise<Row[]>;
  }

  return sql`
    SELECT i.*, ic.name AS category_name
    FROM items i LEFT JOIN item_categories ic ON i.category_id = ic.id
    WHERE i.company_id = ${companyId}
      AND i.deleted_at IS NULL
      ${sql.unsafe(extraSql)}
    ORDER BY i.code ASC LIMIT ${limit}
  ` as Promise<Row[]>;
}

// ── Validation helpers ────────────────────────────────────────────────────────

async function generateItemCode(companyId: string): Promise<string> {
  // MAX of the codes already minted under the ITEM- prefix, not a COUNT of the
  // company's items: count is not max, so after a single item was deleted every
  // later auto-code repeated one already in use. `items_company_id_code_key` on
  // (company_id, code) exists, so that repeat was a hard 23505 that wedged item
  // creation permanently — the count never catches up — not a silent duplicate.
  // The company's item-code lock (migration 864), taken before the MAX, makes a
  // concurrent auto-coded create wait for this one to commit and mint the next
  // code instead of failing 23505; held past 5 s -> 55P03 -> 503 (withErrorHandler).
  await takeCompanyNumberLock(companyId, null, ITEM_CODE_SEED);
  const maxRows = await sql`
    SELECT COALESCE(MAX(CAST(SUBSTRING(code FROM '[0-9]+$') AS INTEGER)), 0) AS max_num
    FROM items WHERE company_id = ${companyId} AND code ~ '^ITEM-[0-9]+$'
  ` as Row[];
  const nextNum = (Number((maxRows[0] as Row)?.max_num) || 0) + 1;
  return `ITEM-${String(nextNum).padStart(4, '0')}`;
}

export async function checkCodeDuplicate(
  companyId: string,
  code: string,
  excludeId?: string
): Promise<boolean> {
  if (excludeId) {
    const rows = await sql`
      SELECT id FROM items
      WHERE company_id = ${companyId} AND (code = ${code} OR (btrim(code, ${ITEM_CODE_WHITESPACE}::TEXT) = ${code} AND deleted_at IS NULL))
        AND id != ${excludeId}
      LIMIT 1
    ` as Row[];
    return rows.length > 0;
  }
  const rows = await sql`
    SELECT id FROM items
    WHERE company_id = ${companyId}
      AND (code = ${code} OR (btrim(code, ${ITEM_CODE_WHITESPACE}::TEXT) = ${code} AND deleted_at IS NULL))
    LIMIT 1
  ` as Row[];
  return rows.length > 0;
}

// ── Mutations ─────────────────────────────────────────────────────────────────

export async function createItem(companyId: string, input: CreateItemInput): Promise<Row> {
  const code = input.code?.trim() || (await generateItemCode(companyId));
  const itemType = input.item_type || 'physical';
  const categoryId = input.category_id ?? null;
  const salesAccountId = input.sales_account_id ?? null;
  const purchasesAccountId = input.purchases_account_id ?? null;
  const costPrice = input.cost_price ?? 0;
  const sellingPriceExcl = input.selling_price_excl ?? 0;
  const sellingPriceIncl = input.selling_price_incl ?? 0;
  const gpPercent = input.gp_percent ?? 0;
  const openingQty = input.opening_qty ?? 0;
  const openingCost = input.opening_cost ?? 0;
  const openingDate = input.opening_date ?? null;
  const isActive = input.is_active !== false;
  const unit = input.unit || 'each';
  const vatOnSales = input.vat_on_sales || 'standard';
  const vatOnPurchases = input.vat_on_purchases || 'standard';
  const notes = input.notes ?? null;
  const imageUrl = input.image_url ?? null;

  const inserted = await sql`
    INSERT INTO items (
      company_id, code, description, item_type, category_id, is_active,
      unit, cost_price, selling_price_excl, selling_price_incl, gp_percent,
      vat_on_sales, vat_on_purchases, sales_account_id, purchases_account_id,
      opening_qty, opening_cost, opening_date, current_qty, notes, image_url
    ) VALUES (
      ${companyId}, ${code}, ${input.description}, ${itemType},
      ${categoryId}::UUID, ${isActive}, ${unit},
      ${costPrice}, ${sellingPriceExcl}, ${sellingPriceIncl}, ${gpPercent},
      ${vatOnSales}, ${vatOnPurchases},
      ${salesAccountId}::UUID, ${purchasesAccountId}::UUID,
      ${openingQty}, ${openingCost}, ${openingDate},
      ${openingQty}, ${notes}, ${imageUrl}
    ) RETURNING *
  ` as Row[];

  log.info('Item created', { code, description: input.description, companyId }, 'accounting');
  return inserted[0]!;
}

/** Throws `ItemStockRefusal` before any write: a tracked item's quantity is the stock ledger's, and one with movements stays tracked. */
export async function updateItem(companyId: string, input: UpdateItemInput): Promise<Row> {
  const { id } = input;
  await assertItemStockEdit(companyId, id, { currentQty: input.current_qty !== undefined, toService: input.item_type === 'service' });
  if (input.clear_typed_quantity) await clearFromItemsApi(companyId, id, input.clear_typed_quantity);

  const updated = await sql`
    UPDATE items SET
      code               = COALESCE(${input.code !== undefined ? String(input.code) : null}, code),
      description        = COALESCE(${input.description !== undefined ? String(input.description) : null}, description),
      item_type          = COALESCE(${input.item_type !== undefined ? String(input.item_type) : null}, item_type),
      -- items_tracked_needs_physical (migration 1005): a service is never tracked, so turning an item into one untracks it.
      inventory_tracked  = CASE WHEN COALESCE(${input.item_type !== undefined ? String(input.item_type) : null}, item_type) = 'service' THEN false ELSE inventory_tracked END,
      category_id        = COALESCE(${input.category_id !== undefined ? String(input.category_id) : null}::UUID, category_id),
      is_active          = COALESCE(${input.is_active !== undefined ? Boolean(input.is_active) : null}, is_active),
      unit               = COALESCE(${input.unit !== undefined ? String(input.unit) : null}, unit),
      cost_price         = COALESCE(${input.cost_price !== undefined ? Number(input.cost_price) : null}, cost_price),
      selling_price_excl = COALESCE(${input.selling_price_excl !== undefined ? Number(input.selling_price_excl) : null}, selling_price_excl),
      selling_price_incl = COALESCE(${input.selling_price_incl !== undefined ? Number(input.selling_price_incl) : null}, selling_price_incl),
      gp_percent         = COALESCE(${input.gp_percent !== undefined ? Number(input.gp_percent) : null}, gp_percent),
      vat_on_sales       = COALESCE(${input.vat_on_sales !== undefined ? String(input.vat_on_sales) : null}, vat_on_sales),
      vat_on_purchases   = COALESCE(${input.vat_on_purchases !== undefined ? String(input.vat_on_purchases) : null}, vat_on_purchases),
      sales_account_id   = COALESCE(${input.sales_account_id !== undefined ? String(input.sales_account_id) : null}::UUID, sales_account_id),
      purchases_account_id = COALESCE(${input.purchases_account_id !== undefined ? String(input.purchases_account_id) : null}::UUID, purchases_account_id),
      opening_qty        = COALESCE(${input.opening_qty !== undefined ? Number(input.opening_qty) : null}, opening_qty),
      opening_cost       = COALESCE(${input.opening_cost !== undefined ? Number(input.opening_cost) : null}, opening_cost),
      opening_date       = COALESCE(${input.opening_date !== undefined ? String(input.opening_date) : null}, opening_date),
      current_qty        = COALESCE(${input.current_qty !== undefined ? Number(input.current_qty) : null}, current_qty),
      notes              = COALESCE(${input.notes !== undefined ? String(input.notes) : null}, notes),
      image_url          = COALESCE(${input.image_url !== undefined ? String(input.image_url) : null}, image_url),
      updated_at         = NOW()
    WHERE id = ${id} AND company_id = ${companyId}
    RETURNING *
  ` as Row[];

  log.info('Item updated', { id, companyId }, 'accounting');
  return updated[0]!;
}

/** Makes the item inactive; `deleted_at` is POST /soft-delete's. An item with stock may be deactivated. */
export async function softDeleteItem(companyId: string, itemId: string): Promise<void> {
  await sql`
    UPDATE items SET is_active = false, updated_at = NOW()
    WHERE id = ${itemId} AND company_id = ${companyId}
  `;
  log.info('Item soft-deleted', { id: itemId, companyId }, 'accounting');
}

export async function itemExists(companyId: string, itemId: string): Promise<boolean> {
  const rows = await sql`
    SELECT id FROM items WHERE id = ${itemId} AND company_id = ${companyId} LIMIT 1
  ` as Row[];
  return rows.length > 0;
}
