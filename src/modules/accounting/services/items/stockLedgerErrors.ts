/**
 * Why a stock movement was refused. `insufficient_stock`: an item's balance in a warehouse would fall below zero on `date`.
 * `item_deleted`: a tracked item was soft-deleted. `default_warehouse_inactive`: none was named and the default is inactive.
 * `typed_quantity`: a tracked item's quantity was entered on the item and has no movements behind it, so a first movement would replace it.
 */
export type StockRefusalCode = 'insufficient_stock' | 'future_stock_date' | 'warehouse_not_found' | 'item_deleted' | 'default_warehouse_inactive' | 'typed_quantity';

/** One item and warehouse that would go negative: the first day it would, and the balance it would then have (a decimal string). */
export interface StockShortfall {
  itemId: string;
  itemCode: string;
  warehouseId: string | null;
  date: string;
  balance: string;
}

/** A refused stock movement, raised before anything is written. The message names at most the caller's own items and dates. */
export class StockLedgerError extends Error {
  readonly code = 'STOCK_LEDGER_REFUSED';
  constructor(message: string, readonly refusal: StockRefusalCode, readonly shortfalls: StockShortfall[] = []) {
    super(message);
    this.name = 'StockLedgerError';
  }
}
