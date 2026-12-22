/**
 * What makes a sent line identical to a stored one (description, quantity, unit price): the key every draft edit matches
 * by (items/itemEditLines, ar/customerInvoiceDraftVat, ar/quoteEditLines, and through it the recurring invoice pages).
 * Split from itemEditLines (which reads the database) so a page can import the same rule.
 *
 * Quantity and price are compared as EXACT decimals rounded the way they are stored (half away from zero:
 * shared/functionalAmounts, the arithmetic the pricing uses), never by float formatting: (1.005).toFixed(2) is "1.00"
 * while the price stores as 1.01. The price to the cent (every unit_price is numeric(15,2)); the quantity to the places
 * the CALLER's rows hold: 2 for quotes, customer invoices and purchase orders (numeric(10,2) / numeric(15,2)); 4 for
 * sales orders (numeric(12,4): new lines are priced to two, lines from before 1064 can hold four), recurring templates
 * (JSON: a legacy template holds what its caller sent) and supplier bills (numeric(12,4)). A value that is not a number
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
