/**
 * Stock ledger suites (Phase C1, migration 1070): tracked items on a purchase order, movements through the ledger service as a real
 * request writes them (one app_user transaction), and what the tables then hold. Disposable databases only.
 */
import type { Pool } from 'pg';
import { prepareStock, writeStock, type StockMovement } from '@/modules/accounting/services/items/stockLedgerService';
import { openRequest, type BillFixture } from './budgetBillFixture';
import { seedQtyPo, type QtyPo } from './grnHarness';
import { withUserTriggersOff } from './triggerModes';

let seq = 0;

export async function seedStockItem(pool: Pool, f: BillFixture, tracked = true, code = `STK-${++seq}`): Promise<string> {
  return String((await pool.query(
    `INSERT INTO items (company_id, code, description, inventory_tracked) VALUES ($1, $2::text, $2::text, $3) RETURNING id`, [f.co, code, tracked])).rows[0].id);
}

/** An item tracked before 1070 whose quantity was typed: the state the migration leaves as it is. */
export async function trackedTyped(pool: Pool, f: BillFixture, qty = '25'): Promise<string> {
  const id = await seedStockItem(pool, f);
  await withUserTriggersOff(pool, 'items', () => pool.query('UPDATE items SET current_qty = $2 WHERE id = $1', [id, qty]));
  return id;
}
/** A row of the old kind, for a product, that also names the item: no movement of the item. */
export async function productRowNaming(pool: Pool, f: BillFixture, itemId: string, warehouseId: string): Promise<void> {
  const product = (await pool.query("INSERT INTO products (company_id, code, name) VALUES ($1, $2, 'p') RETURNING id", [f.co, `P-${itemId.slice(0, 8)}`])).rows[0].id;
  await pool.query("INSERT INTO stock_movements (company_id, product_id, item_id, warehouse_id, movement_type, quantity) VALUES ($1, $2, $3, $4, 'purchase', 2)", [f.co, product, itemId, warehouseId]);
}
export const itemState = async (pool: Pool, id: string) =>
  (await pool.query('SELECT trim_scale(current_qty)::text AS q, inventory_tracked AS t FROM items WHERE id = $1', [id])).rows[0] as { q: string | null; t: boolean };
export const itemCode = async (pool: Pool, id: string): Promise<string> => String((await pool.query('SELECT code FROM items WHERE id = $1', [id])).rows[0].code);

/** An approved PO with one line per item (null: a line that names no item), `qty` ordered on each. */
export async function seedItemPo(pool: Pool, f: BillFixture, itemIds: Array<string | null>, qty = 100): Promise<QtyPo> {
  const po = await seedQtyPo(pool, f, { lines: itemIds.map(() => ({ qty, price: 1 })) });
  for (const [i, item] of itemIds.entries()) if (item) await pool.query('UPDATE po_items SET item_id = $2 WHERE id = $1', [po.items[i], item]);
  return po;
}

/** The tables an item merge re-points, by the document each line hangs from. */
export const LINE_TABLES = ['supplier_invoice_items', 'customer_invoice_items', 'po_items', 'customer_sales_order_items', 'customer_quote_lines'] as const;

/** One line naming the item on a document of each kind, in LINE_TABLES' order; returns the line ids. */
export async function seedLinesNaming(pool: Pool, f: BillFixture, itemId: string): Promise<string[]> {
  const add = async (text: string, params: unknown[]) => String((await pool.query(`${text} RETURNING id`, params)).rows[0].id);
  const tag = crypto.randomUUID().slice(0, 8);
  const customer = await add('INSERT INTO customers (company_id, name) VALUES ($1, $2)', [f.co, `C ${tag}`]);
  const bill = await add(`INSERT INTO supplier_invoices (company_id, invoice_number, supplier_id, invoice_date, subtotal, total_amount, created_by, status)
    VALUES ($1, $2, $3, '2026-06-15', 100, 115, $4, 'draft')`, [f.co, `B-${tag}`, f.supplier, f.owner]);
  const invoice = await add(`INSERT INTO customer_invoices (company_id, invoice_number, customer_id, client_id, subtotal, total_amount, created_by, status)
    VALUES ($1, $2, $3, $3, 100, 115, $4, 'draft')`, [f.co, `I-${tag}`, customer, f.owner]);
  const order = await add(`INSERT INTO customer_sales_orders (company_id, order_number, customer_id, order_date, subtotal, tax_amount, total_amount, status, created_by)
    VALUES ($1, $2, $3, '2026-06-15', 100, 15, 115, 'confirmed', $4)`, [f.co, `S-${tag}`, customer, f.owner]);
  const quote = await add(`INSERT INTO customer_quotes (company_id, quote_number, client_id, quote_date, status, subtotal, tax_rate, tax_amount, total, created_by)
    VALUES ($1, $2, $3, '2026-06-15', 'draft', 100, 15, 15, 115, $4)`, [f.co, `Q-${tag}`, customer, f.owner]);
  return [
    await add('INSERT INTO supplier_invoice_items (supplier_invoice_id, description, quantity, unit_price, line_total, item_id) VALUES ($1, \'x\', 1, 100, 100, $2)', [bill, itemId]),
    await add('INSERT INTO customer_invoice_items (invoice_id, description, quantity, unit_price, amount, item_id) VALUES ($1, \'x\', 1, 100, 100, $2)', [invoice, itemId]),
    (await seedItemPo(pool, f, [itemId])).items[0]!,
    await add('INSERT INTO customer_sales_order_items (sales_order_id, description, quantity, unit_price, tax_rate, line_total, item_id) VALUES ($1, \'x\', 1, 100, 15, 100, $2)', [order, itemId]),
    await add('INSERT INTO customer_quote_lines (quote_id, description, quantity, unit_price, tax_rate, amount, sort_order, item_id) VALUES ($1, \'x\', 1, 100, 15, 100, 1, $2)', [quote, itemId]),
  ];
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
