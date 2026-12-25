/**
 * Lock order tests that do not depend on where PostgreSQL puts a row or which index it picks: two items of which the higher id is
 * certainly first in the table, and a session that can only scan the table from its start. A query that locks in id order then waits on
 * the lower id with the higher one free; one that locks in scan order holds the higher one first.
 */
import type { Pool, PoolClient } from 'pg';

/** Inserts the pair until the higher id lies before the lower one (a freed slot can take a row anywhere); `account` is both its default accounts. */
export async function seedItemsHighFirst(pool: Pool, co: string, account: string | null = null): Promise<{ low: string; high: string }> {
  for (let i = 0; i < 50; i++) {
    const tail = crypto.randomUUID().slice(8);
    const [high, low] = [`ffffffff${tail}`, `00000000${tail}`];
    for (const id of [high, low]) {
      await pool.query(`INSERT INTO items (id, company_id, code, description, inventory_tracked, sales_account_id, purchases_account_id)
        VALUES ($1::uuid, $2, $1::text, $1::text, true, $3, $3)`, [id, co, account]);
    }
    const inTable = (await pool.query('SELECT id::text AS id FROM items WHERE id = ANY($1::uuid[]) ORDER BY ctid', [[high, low]])).rows.map((r) => r.id);
    if (inTable[0] === high) return { low, high };
    await pool.query('DELETE FROM items WHERE id = ANY($1::uuid[])', [[high, low]]);
  }
  throw new Error('the higher id was never placed before the lower one');
}

/** For the rest of the client's transaction, tables are read from their start: no index hands the rows over in id order. */
export const scanTablesOnly = (client: PoolClient) => client.query('SET LOCAL enable_indexscan = off; SET LOCAL enable_indexonlyscan = off; SET LOCAL enable_bitmapscan = off');
