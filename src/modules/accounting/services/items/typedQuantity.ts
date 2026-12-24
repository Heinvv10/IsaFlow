/**
 * A quantity entered on an item, mostly its opening quantity (Phase C1, docs/design/items-inventory-po-mcp.md rule 11): what refuses to write over it says, and the
 * rule for clearing it; and how a quantity a caller types is read. PURE: no database. The clearing itself is typedQuantityClear.
 */

/** `quantity` (on hand) and `opening` (`opening_qty`) are decimal strings, '0' for none, as `LockedItem`'s. */
interface TypedItem { code: string; quantity: string; opening: string }

/** The opening quantities, which is what the user typed on New Item and will recognise; '' when none of the items has one. */
function openingSentence(items: readonly TypedItem[]): string {
  const some = items.filter((i) => i.opening !== '0');
  if (some.length === 0) return '';
  const each = some.map((i) => `${items.length === 1 ? 'This item' : `Item ${i.code}`} has an opening quantity of ${i.opening}`);
  return `${each.join('. ')}. ${some.length === 1 ? 'It is' : 'They are'} not counted yet. `;
}

/**
 * Why tracking is not turned on, or a first movement not written, over it. Every quantity on hand is named: the user has to write it down,
 * and it, not the opening quantity, is the number that clears it. No full stop at the end: a goods receipt refusal adds its own ending.
 */
export function typedQuantityMessage(items: readonly TypedItem[]): string {
  const [first] = items;
  const opening = openingSentence(items);
  const one = items.length === 1;
  const n = first!.quantity;
  const [what, note, how] = one
    ? [`Item ${first!.code} shows a quantity of ${n} that was entered on the item, with no stock movements behind it. ${opening ? '' : 'Tracked stock does not count it yet. '}`,
      `write ${n} down, because it has to be entered again when opening stock can be counted. Then clear ${opening && first!.opening !== n ? `${n}, the quantity on hand, not the opening quantity` : 'it'}`, n]
    : [`Items ${items.map((i) => `${i.code} (${i.quantity})`).join(', ')} show quantities that were entered on the items, with no stock movements behind them. Tracked stock does not count them yet. `,
      'write these quantities down, because they have to be entered again when opening stock can be counted. Then clear them, one item at a time', 'its quantity'];
  return `${opening}${what}To start counting from 0, first ${note}: ask a connected assistant (update_item with clear_typed_quantity: ${how}) or send clear_typed_quantity (${how}) to the items API. Then try again`;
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

/** What the two quantity columns of `items` hold: below this, with 4 decimals. */
const BELOW = { current_qty: 1e15, opening_qty: 1e8 };

/**
 * A quantity a caller enters in `field`, as decimal text, or why not: a finite number or its plain decimal text. A blank, null, true or any
 * other text is refused, never read as 0: that would put 0 over a quantity nobody meant to change. The caller skips a field left out.
 */
export function enteredQuantity(raw: unknown, field: keyof typeof BELOW): { ok: true; quantity: string } | { ok: false; reason: string } {
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(raw) ? raw.trim() : '';
  if (text === '' || !Number.isFinite(Number(text))) return { ok: false, reason: `${field} must be a number (for example 25 or 2.5), or left out` };
  // Judged as the column will round it.
  if (Math.abs(Number(Number(text).toFixed(4))) >= BELOW[field]) return { ok: false, reason: `${field} is too large` };
  return { ok: true, quantity: text };
}

/** Why `asked` may not be cleared from the item, or null. `inLedger`: it has item movements, so its quantity is their sum. */
export function clearRefusal(item: Omit<TypedItem, 'opening'>, inLedger: boolean, asked: string): { code: string; reason: string } | null {
  if (inLedger) return { code: 'has_stock_movements', reason: `the quantity of ${item.code} is the sum of its stock movements, so there is no typed quantity to clear` };
  if (item.quantity === asked) return null;
  return {
    code: 'typed_quantity_mismatch',
    reason: `item ${item.code} has a quantity of ${item.quantity}, not ${asked}, so nothing was cleared. Check that ${item.quantity} may be cleared and write it down, then send clear_typed_quantity: ${item.quantity}`,
  };
}
