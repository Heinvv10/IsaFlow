/**
 * What a tracked item's quantity counts, in the user's words: the ONE copy, for the pages, the items API and the MCP tools. PURE and safe
 * to import in the browser. Drop it when sales take stock off (docs/design/items-inventory-po-mcp.md rule 12).
 */
export const STOCK_COUNTS_RECEIPTS_ONLY = 'Counts goods received only; sales are not taken off yet.';

/** An item row for the items API: a tracked one also says what its quantity counts. */
export function withQuantityNote<T extends Record<string, unknown>>(row: T): T | (T & { quantity_note: string }) {
  return row.inventory_tracked === true ? { ...row, quantity_note: STOCK_COUNTS_RECEIPTS_ONLY } : row;
}
