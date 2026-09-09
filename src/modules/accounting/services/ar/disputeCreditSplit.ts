/**
 * K-056: splitting a disputed GROSS amount into the net/VAT halves the credit
 * note has to carry.
 *
 * `customer_invoice_disputes.disputed_amount` is VAT-inclusive by construction —
 * `raiseDispute` bounds it by `total_amount - amount_paid` and `total_amount`
 * includes VAT. The dispute credit used to book that whole gross as net at
 * taxRate 0, which reversed revenue by the VAT portion too much and never
 * recovered the output VAT already declared.
 *
 * Kept out of disputeService.ts so the arithmetic is unit-testable without a
 * database.
 */

export const round2 = (n: number): number => Math.round(n * 100) / 100;

export interface DisputeCreditSplit {
  subtotal: number;
  taxRate: number;
  taxAmount: number;
}

/**
 * The VAT is derived from the gross first and the net is the remainder, so
 * `subtotal + taxAmount` reproduces the disputed gross to the cent and the
 * customer's balance relief is unchanged. A zero-rated or exempt invoice has no
 * VAT to reverse and stays at rate 0 / VAT 0, exactly as before.
 */
export function splitDisputedGross(gross: number, rate: number): DisputeCreditSplit {
  if (!Number.isFinite(rate) || rate <= 0) {
    return { subtotal: round2(gross), taxRate: 0, taxAmount: 0 };
  }
  const taxAmount = round2((gross * rate) / (100 + rate));
  return { subtotal: round2(gross - taxAmount), taxRate: rate, taxAmount };
}

/**
 * The rate to split at. A line-scoped dispute takes that line's own rate, so a
 * zero-rated line on a mixed invoice credits no VAT. An invoice-scoped dispute
 * takes the invoice's blended rate (VAT / net) — the header rate on a
 * single-rate invoice, and the correct proportion on a mixed one.
 * `tax_rate` is numeric(5,2), hence the rounding.
 */
export function disputeCreditRate(
  lineTaxRate: number | null,
  invoiceNet: number,
  invoiceVat: number,
): number {
  if (lineTaxRate != null && Number.isFinite(lineTaxRate)) return lineTaxRate;
  return invoiceNet > 0 ? round2((invoiceVat / invoiceNet) * 100) : 0;
}
