/**
 * A quantity typed by hand on an item (Phase C1, docs/design/items-inventory-po-mcp.md rule 11): what refuses to write over it says, and the
 * rule for clearing it. PURE: no database. The clearing itself is typedQuantityClear.
 */

/** `quantity` is a decimal string, as `LockedItem.quantity`. */
interface TypedItem { code: string; quantity: string }

/** Why tracking is not turned on, or a first movement not written, over it. Every quantity is named: the user has to write it down. */
export function typedQuantityMessage(items: readonly TypedItem[]): string {
  const [first] = items;
  const [what, note, how] = items.length === 1
    ? [`Item ${first!.code} has a quantity of ${first!.quantity} that was typed in by hand, with no stock movements behind it`,
      `write ${first!.quantity} down, because it will have to be entered again as opening stock later. Then clear it`, first!.quantity]
    : [`Items ${items.map((i) => `${i.code} (${i.quantity})`).join(', ')} have quantities that were typed in by hand, with no stock movements behind them`,
      'write these quantities down, because they will have to be entered again as opening stock later. Then clear them, one item at a time', 'its quantity'];
  return `${what}. Opening stock cannot be recorded yet. To start counting from 0 instead, first ${note}: ask a connected assistant (update_item with clear_typed_quantity: ${how}) or send clear_typed_quantity (${how}) to the items API. Then try again`;
}

/**
 * The quantity a caller asks to clear, as the decimal string the database gives for it, or null when it is not one: a number, or its
 * decimal text (a number beyond 15 digits does not survive JSON). 'NaN' is one an old edit could store.
 */
export function quantityText(raw: unknown): string | null {
  const t = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (typeof raw === 'string' && t === 'NaN') return t;
  const m = /^(-?)0*(\d{1,15})(?:\.(\d{1,4}))?$/.exec(t);
  if (!m) return null;
  const decimals = (m[3] ?? '').replace(/0+$/, '');
  const digits = decimals ? `${m[2]}.${decimals}` : m[2]!;
  return digits === '0' ? '0' : `${m[1]}${digits}`;
}

/** Why `asked` may not be cleared from the item, or null. `inLedger`: it has item movements, so its quantity is their sum. */
export function clearRefusal(item: TypedItem, inLedger: boolean, asked: string): { code: string; reason: string } | null {
  if (inLedger) return { code: 'has_stock_movements', reason: `the quantity of ${item.code} is the sum of its stock movements, so there is no typed quantity to clear` };
  if (item.quantity === asked) return null;
  return {
    code: 'typed_quantity_mismatch',
    reason: `item ${item.code} has a quantity of ${item.quantity}, not ${asked}, so nothing was cleared. Check that ${item.quantity} may be cleared and write it down, then send clear_typed_quantity: ${item.quantity}`,
  };
}
