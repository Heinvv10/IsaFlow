/**
 * The rate a km a stored travel row shows, in cents: its amount over its km, or none for 0 km (the rate is not stored). The
 * grid's box and the save's "what was shown" (useRunInputs, payrollRunUnitsInput) read it the same way. Pure.
 */
export const travelRateCents = (quantity: number, amount: number): number | null =>
  quantity > 0 ? Math.round((amount / quantity) * 100) : null;

/** quantity x rate in cents: both taken to hundredths first, so the product is exact (no 0.1 x 3 float noise). */
export const hoursAmountCents = (quantity: number, unitPrice: number): number =>
  Math.round((Math.round(quantity * 100) * Math.round(unitPrice * 100)) / 100);
