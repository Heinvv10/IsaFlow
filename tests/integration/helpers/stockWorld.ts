/**
 * Stock ledger suites (Phase C1, migration 1069): tracked items on a purchase order, movements through the ledger service as a real
 * request writes them (one app_user transaction), and what the tables then hold. Disposable databases only.
 */
import type { Pool } from 'pg';
import { prepareStock, writeStock, type StockMovement } from '@/modules/accounting/services/items/stockLedgerService';
import { openRequest, type BillFixture } from './budgetBillFixture';
import { seedQtyPo, type QtyPo } from './grnHarness';

let seq = 0;

export async function seedStockItem(pool: Pool, f: BillFixture, tracked = true, code = `STK-${++seq}`): Promise<string> {
  return String((await pool.query(
    `INSERT INTO items (company_id, code, description, inventory_tracked) VALUES ($1, $2::text, $2::text, $3) RETURNING id`, [f.co, code, tracked])).rows[0].id);
}

/** An approved PO with one line per item (null: a line that names no item), `qty` ordered on each. */
export async function seedItemPo(pool: Pool, f: BillFixture, itemIds: Array<string | null>, qty = 100): Promise<QtyPo> {
  const po = await seedQtyPo(pool, f, { lines: itemIds.map(() => ({ qty, price: 1 })) });
  for (const [i, item] of itemIds.entries()) if (item) await pool.query('UPDATE po_items SET item_id = $2 WHERE id = $1', [po.items[i], item]);
  return po;
}

export async function seedWarehouse(pool: Pool, co: string | null, code: string, extra: { isDefault?: boolean; active?: boolean } = {}): Promise<string> {
  return String((await pool.query(
    `INSERT INTO warehouses (company_id, code, name, is_default, is_active) VALUES ($1, $2, $2, $3, $4) RETURNING id`,
    [co, code, extra.isDefault ?? false, extra.active ?? true])).rows[0].id);
}

export type Move = Pick<StockMovement, 'itemId' | 'movementType' | 'quantity' | 'movementDate'> & { warehouseId?: string | null; sourceLineId?: string };
export const moves = (list: Move[]): StockMovement[] =>
  list.map((m) => ({ ...m, warehouseId: m.warehouseId ?? null, sourceLineId: m.sourceLineId ?? crypto.randomUUID() }));

/** Prepare and write movements in one committed request; returns the source document's id. */
export async function move(pool: Pool, f: BillFixture, list: Move[]): Promise<string> {
  const doc = crypto.randomUUID();
  const req = await openRequest(pool, f, f.owner);
  try {
    await req.run(async () => {
      const prepared = await prepareStock(f.co, moves(list));
      if (prepared) await writeStock(prepared, { type: 'test_document', id: doc }, f.owner);
    });
    await req.commit();
    return doc;
  } catch (err) {
    await req.rollback();
    throw err;
  }
}

export interface MovementRow {
  type: string; qty: string; day: string; warehouse_id: string; reference_id: string; reverses: string | null; unit_cost: string | null; total_cost: string | null;
}
export async function movementsOf(pool: Pool, itemId: string): Promise<MovementRow[]> {
  return (await pool.query(
    `SELECT movement_type AS type, trim_scale(quantity)::text AS qty, to_char(movement_date, 'YYYY-MM-DD') AS day, warehouse_id, reference_id,
            reverses_movement_id AS reverses, unit_cost, total_cost
       FROM stock_movements WHERE item_id = $1 AND product_id IS NULL ORDER BY movement_date, created_at, (reverses_movement_id IS NOT NULL)`, [itemId])).rows;
}

export const onHand = async (pool: Pool, itemId: string): Promise<string> =>
  String((await pool.query('SELECT trim_scale(current_qty)::text AS q FROM items WHERE id = $1', [itemId])).rows[0].q);

/** The ledger's own rows and warehouses, before the items and the company go. */
export async function dropStock(pool: Pool, f: BillFixture | undefined): Promise<void> {
  if (!f) return;
  await pool.query('DELETE FROM stock_movements WHERE company_id = $1', [f.co]);
  await pool.query('DELETE FROM warehouses WHERE company_id = $1', [f.co]);
}
