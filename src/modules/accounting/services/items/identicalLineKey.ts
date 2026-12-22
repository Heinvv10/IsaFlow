/**
 * What makes a sent line identical to a stored one (description, quantity, unit price): the key every draft edit matches
 * by (items/itemEditLines, ar/customerInvoiceDraftVat, ar/quoteEditLines, and through it the recurring invoice pages).
 * Split from itemEditLines (which reads the database) so a page can import the same rule.
 *
 * Pure: safe in a client bundle.
 */
export const identicalLineKey = (description: string, quantity: unknown, unitPrice: unknown): string =>
  JSON.stringify([description, Number(quantity).toFixed(4), Number(unitPrice).toFixed(2)]);
