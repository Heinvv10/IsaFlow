/**
 * The stock ledger: the ONE writer of an item's `stock_movements` rows and of `items.current_qty` for a tracked item (Phase C1,
 * quantities only, posts nothing; rules in docs/design/items-inventory-po-mcp.md "Phase C ruling and split", schema in migration 1070).
 *
 * Two steps, because withAuth commits a 4xx, so every refusal must come before the caller's first write:
 *   1. `prepareStock` / `prepareStockReversal`: lock the item rows FOR NO KEY UPDATE in id order (5 s row-lock budget), then judge. Writes
 *      nothing. The caller holds its own locks first (a receipt: the PO, then its lines).
 *   2. `writeStock`: insert the rows and refresh `current_qty`. Same transaction, so the locks still hold.
 *
 * NEVER NEGATIVE (rule 7): for each item and warehouse the running balance is summed by day in SQL numerics over the stored rows
 * plus the proposed ones, and refused if it is below zero on the first proposed outbound day or on any later one. The item lock comes
 * first and the sum is a statement of its own after it, so it sees what a writer that held the lock committed.
 *
 * An item row has `item_id` and no `product_id`; a legacy product row that also names an item is not part of the item's balance.
 * Item rows carry NO cost (NULL, never 0) until Phase C2.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { todayInSast } from '@/lib/saDateParser';
import { RowLockTimeoutError, withRowLockBudget } from '../core/rowLockBudget';
import { StockLedgerError, type StockShortfall } from './stockLedgerErrors';
import { INBOUND_MOVEMENT_TYPES, OUTBOUND_MOVEMENT_TYPES } from './stockValuationService';
import { typedQuantityMessage } from './typedQuantity';

export { StockLedgerError } from './stockLedgerErrors';

const INBOUND = [...INBOUND_MOVEMENT_TYPES] as string[];
const OUTBOUND = [...OUTBOUND_MOVEMENT_TYPES] as string[];

/** The type that takes each ledger type back. Migration 1070's `reverses_movement_type` is the same map turned round. */
export const REVERSAL_OF: Record<string, string> = {
  grn: 'grn_reversal', issue: 'issue_reversal', adjustment_in: 'adjustment_out', adjustment_out: 'adjustment_in',
  transfer_in: 'transfer_out', transfer_out: 'transfer_in',
};

export interface StockSource {
  /** `stock_movements.reference_type`, e.g. `goods_received_note`. */
  type: string;
  id: string;
}

export interface StockMovement {
  itemId: string;
  /** null: the company's default warehouse, created by `writeStock` if the company has none yet. */
  warehouseId: string | null;
  movementType: string;
  /** A positive magnitude; the direction is the type's. A decimal string where it came from the database. */
  quantity: number | string;
  /** YYYY-MM-DD */
  movementDate: string;
  /** The document line that writes it: one line writes one movement (stock_movements_source_line_key). */
  sourceLineId: string;
  reversesMovementId?: string;
}

/** Movements judged and their items locked: only `writeStock` takes it, so a movement is never written unchecked. */
export class PreparedStock {
  private constructor(readonly companyId: string, readonly movements: readonly StockMovement[]) {}
  /** Internal to this module: use `prepareStock` or `prepareStockReversal`. */
  static checked(companyId: string, movements: readonly StockMovement[]): PreparedStock { return new PreparedStock(companyId, movements); }
}

/** An item as its locked row says it is; `id` is the database's spelling, `quantity` its `current_qty` and `opening` its `opening_qty`, decimal strings ('0' for none). */
export interface LockedItem { id: string; code: string; tracked: boolean; deleted: boolean; quantity: string; opening: string }

/**
 * Lock the company's items among `itemIds` in id order. Answers position by position: the item `itemIds[i]` names, or null when it is
 * none of this company's. PostgreSQL does the matching, because it reads spellings of a uuid (`{...}`, no hyphens) that text comparison
 * misses: never look a caller's id up in what this returns. `trackedOnly` leaves untracked items alone (null, not locked).
 *
 * After a wait every column is the locked row's, the tracking filter included: PostgreSQL re-reads it once the lock is held.
 *
 * FOR NO KEY UPDATE, not FOR UPDATE: a document line naming an item holds its row FOR KEY SHARE through the foreign key, which only
 * FOR UPDATE conflicts with, and a line naming the same items in the other order would then deadlock with a receipt. For the same
 * reason the ledger's UPDATE of items sets current_qty alone, and the triggers on items are AFTER triggers (migration 1070).
 */
export async function lockStockItems(
  companyId: string, itemIds: readonly string[], opts: { trackedOnly: boolean; deadline?: number },
): Promise<Array<LockedItem | null>> {
  if (itemIds.length === 0) return [];
  const rows = await withRowLockBudget(async () => (await sql`
    SELECT id::text AS id, code, inventory_tracked, deleted_at IS NOT NULL AS deleted, trim_scale(COALESCE(current_qty, 0))::text AS quantity, trim_scale(COALESCE(opening_qty, 0))::text AS opening,
           array_positions(${[...itemIds]}::uuid[], id) AS places FROM items
     WHERE company_id = ${companyId}::uuid AND id = ANY(${[...itemIds]}::uuid[]) AND (inventory_tracked OR NOT ${opts.trackedOnly}::boolean)
     ORDER BY id FOR NO KEY UPDATE
  `) as DbRow[], () => new RowLockTimeoutError('A stock item'), { deadline: opts.deadline });
  const locked: Array<LockedItem | null> = itemIds.map(() => null);
  for (const r of rows) {
    for (const place of r.places as number[]) {
      locked[place - 1] = { id: String(r.id), code: String(r.code), tracked: r.inventory_tracked === true, deleted: r.deleted === true, quantity: String(r.quantity), opening: String(r.opening) };
    }
  }
  return locked;
}

/** The company's warehouse with this id, active. Another company's, a seeded one with no company, or none at all is refused alike. */
export async function assertCompanyWarehouse(companyId: string, warehouseId: string): Promise<void> {
  const rows = (await sql`
    SELECT 1 FROM warehouses WHERE id = ${warehouseId}::uuid AND company_id = ${companyId}::uuid AND is_active IS NOT FALSE
  `) as DbRow[];
  if (rows.length === 0) throw new StockLedgerError('The warehouse is not an active warehouse of this company', 'warehouse_not_found');
}

const defaultInactive = (code: string) => new StockLedgerError(
  `The default warehouse (${code}) is inactive, so nothing can be received into it. Contact support to have it made active again`, 'default_warehouse_inactive');

/**
 * The company's default warehouse: the one marked default, else its MAIN; null when it has neither yet. The one place this is decided:
 * a balance is judged in the warehouse the movement is then written to. Never a seeded warehouse with no company. Refused when inactive,
 * here, because this runs before the first write.
 */
async function defaultWarehouseId(companyId: string): Promise<string | null> {
  const row = ((await sql`
    SELECT id::text AS id, code, is_active IS NOT FALSE AS active FROM warehouses
     WHERE company_id = ${companyId}::uuid AND (is_default OR code = 'MAIN') ORDER BY is_default IS TRUE DESC LIMIT 1
  `) as DbRow[])[0];
  if (row && row.active !== true) throw defaultInactive(String(row.code));
  return row ? String(row.id) : null;
}

/**
 * The company's default warehouse, created (code MAIN) the first time one is needed. Race-safe: a second creator waits on the unique
 * (company_id, code) for the first to commit and then gets the same row, unless that one is inactive.
 */
export async function ensureDefaultWarehouse(companyId: string): Promise<string> {
  const existing = await defaultWarehouseId(companyId);
  if (existing) return existing;
  const rows = await withRowLockBudget(async () => (await sql`
    INSERT INTO warehouses (company_id, code, name, location_type, is_default)
    VALUES (${companyId}::uuid, 'MAIN', 'Main warehouse', 'warehouse', true)
    ON CONFLICT (company_id, code) DO UPDATE SET is_default = true WHERE warehouses.is_active IS NOT FALSE
    RETURNING id::text AS id
  `) as DbRow[], () => new RowLockTimeoutError('The default warehouse'));
  if (!rows[0]) throw defaultInactive('MAIN'); // an inactive MAIN was committed since `defaultWarehouseId` read none
  return String(rows[0].id);
}

/** Every item and warehouse whose balance the movements would take below zero, at the first day they would (rule 7). */
async function shortfalls(companyId: string, movements: readonly StockMovement[]): Promise<StockShortfall[]> {
  const rows = (await sql`
    WITH proposed AS (
      SELECT item_id, warehouse_id, movement_date, CASE WHEN type = ANY(${OUTBOUND}::text[]) THEN -quantity ELSE quantity END AS delta
        FROM unnest(${movements.map((m) => m.itemId)}::uuid[], ${movements.map((m) => m.warehouseId)}::uuid[], ${movements.map((m) => m.movementDate)}::date[],
                    ${movements.map((m) => m.movementType)}::text[], ${movements.map((m) => String(m.quantity))}::numeric[])
             AS p(item_id, warehouse_id, movement_date, type, quantity)
    ), days AS (
      SELECT item_id, warehouse_id, movement_date, sum(delta) AS delta FROM (
        SELECT item_id, warehouse_id, movement_date, delta FROM proposed
        UNION ALL
        SELECT sm.item_id, sm.warehouse_id, sm.movement_date,
               CASE WHEN sm.movement_type = ANY(${INBOUND}::text[]) THEN sm.quantity WHEN sm.movement_type = ANY(${OUTBOUND}::text[]) THEN -sm.quantity END
          FROM stock_movements sm
         WHERE sm.company_id = ${companyId}::uuid AND sm.product_id IS NULL
           AND (sm.item_id, sm.warehouse_id) IN (SELECT item_id, warehouse_id FROM proposed)
      ) m GROUP BY item_id, warehouse_id, movement_date
    ), running AS (
      SELECT item_id, warehouse_id, movement_date, sum(delta) OVER (PARTITION BY item_id, warehouse_id ORDER BY movement_date) AS balance FROM days
    )
    SELECT DISTINCT ON (i.code, r.item_id, r.warehouse_id) r.item_id::text AS item_id, i.code, r.warehouse_id::text AS warehouse_id,
           to_char(r.movement_date, 'YYYY-MM-DD') AS day, trim_scale(r.balance)::text AS balance
      FROM running r JOIN items i ON i.id = r.item_id AND i.company_id = ${companyId}::uuid
     WHERE r.balance < 0
       AND r.movement_date >= (SELECT min(p.movement_date) FROM proposed p
                                WHERE p.item_id = r.item_id AND p.warehouse_id IS NOT DISTINCT FROM r.warehouse_id AND p.delta < 0)
     ORDER BY i.code, r.item_id, r.warehouse_id, r.movement_date
  `) as DbRow[];
  return rows.map((r) => ({
    itemId: String(r.item_id), itemCode: String(r.code), warehouseId: r.warehouse_id == null ? null : String(r.warehouse_id), date: String(r.day), balance: String(r.balance),
  }));
}

async function judged(companyId: string, movements: readonly StockMovement[]): Promise<PreparedStock> {
  const today = todayInSast();
  const future = movements.find((m) => m.movementDate > today);
  if (future) throw new StockLedgerError(`Stock cannot move on a future date (${future.movementDate})`, 'future_stock_date');
  if (movements.some((m) => OUTBOUND.includes(m.movementType))) {
    const short = await shortfalls(companyId, movements);
    if (short.length > 0) {
      const named = short.slice(0, 10).map((s) => `${s.itemCode} would be ${s.balance} on ${s.date}`).join('; ');
      throw new StockLedgerError(`Not enough stock: ${named}${short.length > 10 ? ` and ${short.length - 10} more` : ''}`, 'insufficient_stock', short);
    }
  }
  return PreparedStock.checked(companyId, movements);
}

/**
 * An item tracked before migration 1070 may hold a quantity entered on it (its opening quantity), which its first movement would write over: refused, never
 * replaced. An item that has movements is not judged: its quantity is the ledger's. Read after the lock, in a statement of its own.
 */
async function assertNoTypedQuantity(companyId: string, locked: ReadonlyArray<LockedItem | null>): Promise<void> {
  const some = new Map(locked.flatMap((i) => (i && i.quantity !== '0' ? [[i.id, i] as const] : [])));
  if (some.size === 0) return;
  const moved = (await sql`
    SELECT DISTINCT item_id::text AS id FROM stock_movements WHERE company_id = ${companyId}::uuid AND product_id IS NULL AND item_id = ANY(${[...some.keys()]}::uuid[])
  `) as DbRow[];
  for (const r of moved) some.delete(String(r.id));
  if (some.size > 0) throw new StockLedgerError(typedQuantityMessage([...some.values()]), 'typed_quantity');
}

/**
 * Lock the tracked items among `movements` and judge them. Movements of an untracked item are dropped (C1 is opt-in per item): null
 * when none is left. A tracked item that has been deleted is refused: its stock would be on an item no screen shows. An inactive one
 * is not: goods that arrive are recorded. One whose quantity was typed by hand is refused (`assertNoTypedQuantity`). Every named warehouse must already be the company's (`assertCompanyWarehouse`).
 */
export async function prepareStock(companyId: string, movements: readonly StockMovement[], opts: { deadline?: number } = {}): Promise<PreparedStock | null> {
  const locked = await lockStockItems(companyId, movements.map((m) => m.itemId), { trackedOnly: true, deadline: opts.deadline });
  const mine = movements.flatMap((m, i) => { const item = locked[i]; return item ? [{ ...m, itemId: item.id }] : []; });
  if (mine.length === 0) return null;
  const gone = [...new Set(locked.flatMap((i) => (i?.deleted ? [i.code] : [])))];
  if (gone.length > 0) {
    throw new StockLedgerError(`${gone.length === 1 ? `Item ${gone[0]} has` : `Items ${gone.join(', ')} have`} been deleted, so stock cannot be moved on ${gone.length === 1 ? 'it' : 'them'}. Leave ${gone.length === 1 ? 'its line' : 'their lines'} out, or contact support to have ${gone.length === 1 ? 'the item' : 'the items'} restored first`, 'item_deleted');
  }
  await assertNoTypedQuantity(companyId, locked);
  const main = mine.some((m) => m.warehouseId === null) ? await defaultWarehouseId(companyId) : null;
  return judged(companyId, mine.map((m) => (m.warehouseId === null ? { ...m, warehouseId: main } : m)));
}

/** The rows `source` wrote that nothing has reversed yet. */
async function unreversed(companyId: string, source: StockSource): Promise<DbRow[]> {
  return (await sql`
    SELECT sm.id::text AS id, sm.item_id::text AS item_id, sm.warehouse_id::text AS warehouse_id, sm.movement_type, sm.quantity::text AS quantity,
           to_char(sm.movement_date, 'YYYY-MM-DD') AS movement_date, sm.source_line_id::text AS source_line_id
      FROM stock_movements sm
     WHERE sm.company_id = ${companyId}::uuid AND sm.product_id IS NULL AND sm.reference_type = ${source.type} AND sm.reference_id = ${source.id}::uuid
       AND sm.reverses_movement_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM stock_movements r WHERE r.reverses_movement_id = sm.id)
     ORDER BY sm.id
  `) as DbRow[];
}

/**
 * The reversal of everything `source` wrote, judged; null when it wrote nothing (its items were not tracked then) or it is already
 * reversed. Each reversing row is dated as its original: a cancelled receipt never happened, so what was issued out of it is short
 * from that day on and the reversal is refused, whatever has been received since. An item deleted since does not stop it.
 */
export async function prepareStockReversal(companyId: string, source: StockSource, opts: { deadline?: number } = {}): Promise<PreparedStock | null> {
  const found = await unreversed(companyId, source);
  if (found.length === 0) return null;
  await lockStockItems(companyId, found.map((r) => String(r.item_id)), { trackedOnly: false, deadline: opts.deadline });
  const rows = await unreversed(companyId, source); // again under the locks: another reversal of this source may have committed
  if (rows.length === 0) return null;
  return judged(companyId, rows.map((r) => {
    const movementType = REVERSAL_OF[String(r.movement_type)];
    if (!movementType) throw new Error(`stock ledger: a ${String(r.movement_type)} movement has no reversal`);
    return {
      itemId: String(r.item_id), warehouseId: String(r.warehouse_id), movementType, quantity: String(r.quantity), movementDate: String(r.movement_date),
      sourceLineId: String(r.source_line_id), reversesMovementId: String(r.id),
    };
  }));
}

/** The item's stock over every warehouse, as a decimal string: the sum of its item rows, not the `current_qty` cache. Lock the item first. */
export async function stockOnHand(companyId: string, itemId: string): Promise<string> {
  const row = ((await sql`
    SELECT trim_scale(COALESCE(sum(CASE WHEN movement_type = ANY(${INBOUND}::text[]) THEN quantity WHEN movement_type = ANY(${OUTBOUND}::text[]) THEN -quantity END), 0))::text AS q
      FROM stock_movements WHERE company_id = ${companyId}::uuid AND item_id = ${itemId}::uuid AND product_id IS NULL
  `) as DbRow[])[0]!;
  return String(row.q);
}

/**
 * `current_qty` of these items := the signed sum of their item rows, over every warehouse. An untracked item's quantity is typed, never the ledger's.
 * The caller holds the item locks.
 */
async function syncItemQuantities(companyId: string, itemIds: readonly string[]): Promise<void> {
  await sql`
    UPDATE items i SET current_qty = COALESCE((
      SELECT sum(CASE WHEN sm.movement_type = ANY(${INBOUND}::text[]) THEN sm.quantity WHEN sm.movement_type = ANY(${OUTBOUND}::text[]) THEN -sm.quantity END)
        FROM stock_movements sm WHERE sm.company_id = i.company_id AND sm.item_id = i.id AND sm.product_id IS NULL), 0)
     WHERE i.company_id = ${companyId}::uuid AND i.id = ANY(${[...new Set(itemIds)]}::uuid[]) AND i.inventory_tracked
  `;
}

/**
 * Write prepared movements for `source` and refresh the items' `current_qty`. A source line that already wrote a movement is refused by
 * stock_movements_source_line_key (23505). Returns the warehouses written to.
 */
export async function writeStock(prepared: PreparedStock, source: StockSource, userId: string): Promise<string[]> {
  const { companyId, movements } = prepared;
  const main = movements.some((m) => m.warehouseId === null) ? await ensureDefaultWarehouse(companyId) : null;
  const warehouses = movements.map((m) => m.warehouseId ?? main!);
  const written = (await sql`
    INSERT INTO stock_movements (company_id, item_id, warehouse_id, movement_type, quantity, unit_cost, total_cost, movement_date,
                                 reference_type, reference_id, source_line_id, reverses_movement_id, created_by)
    SELECT ${companyId}::uuid, m.item_id, m.warehouse_id, m.movement_type, m.quantity, NULL, NULL, m.movement_date,
           ${source.type}, ${source.id}::uuid, m.source_line_id, m.reverses_movement_id, ${userId}
      FROM unnest(${movements.map((m) => m.itemId)}::uuid[], ${warehouses}::uuid[], ${movements.map((m) => m.movementType)}::text[],
                  ${movements.map((m) => String(m.quantity))}::numeric[], ${movements.map((m) => m.movementDate)}::date[],
                  ${movements.map((m) => m.sourceLineId)}::uuid[], ${movements.map((m) => m.reversesMovementId ?? null)}::uuid[])
           AS m(item_id, warehouse_id, movement_type, quantity, movement_date, source_line_id, reverses_movement_id)
    RETURNING id
  `) as DbRow[];
  if (written.length !== movements.length) throw new Error(`stock ledger: wrote ${written.length} of ${movements.length} movements`);
  await syncItemQuantities(companyId, movements.map((m) => m.itemId));
  return [...new Set(warehouses)];
}
