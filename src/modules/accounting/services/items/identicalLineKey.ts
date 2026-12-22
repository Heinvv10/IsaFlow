/**
 * What makes a sent line identical to a stored one (description, quantity, unit price): the key every draft edit matches
 * by (items/itemEditLines, ar/customerInvoiceDraftVat, ar/quoteEditLines, and through it the recurring invoice pages).
 * Split from itemEditLines (which reads the database) so a page can import the same rule.
 *
 * Quantity and price are compared as EXACT decimals rounded the way they are stored (half away from zero:
 * shared/functionalAmounts, the arithmetic the pricing uses), never by float formatting: (1.005).toFixed(2) is "1.00"
 * while the price stores as 1.01. The price to the cent (every unit_price is numeric(15,2)); the quantity to the places
 * the CALLER's table stores: 2 for quotes, sales orders (priced to two places), recurring templates, customer invoices and
 * purchase orders, 4 for supplier bills (supplier_invoice_items.quantity numeric(12,4)). A value that is not a number
 * keys as such and matches no number.
 *
 * Pure: safe in a client bundle.
 */
import { parseDecimal, roundTo } from '../shared/functionalAmounts';

function exact(value: unknown, places: number): string {
  const n = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) return 'NaN';
  const d = roundTo(parseDecimal(n), places);
  return String(d.digits * 10n ** BigInt(places - d.scale));
}

export type QuantityPlaces = 2 | 4;

export const identicalLineKey = (description: string, quantity: unknown, unitPrice: unknown, quantityPlaces: QuantityPlaces): string =>
  JSON.stringify([description, exact(quantity, quantityPlaces), exact(unitPrice, 2)]);
