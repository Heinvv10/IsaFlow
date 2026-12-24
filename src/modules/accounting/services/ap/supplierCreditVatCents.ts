/** VAT on whole cents, for supplier credit notes against a bill. */
/**
 * The VAT a note takes from what its bill has left. Each line's VAT is rounded on
 * its own, so notes can together come to a cent or two more or less than the bill's VAT: within ONE CENT PER LINE of this note,
 * a note above what is left takes exactly what is left. A note that takes the last of the net takes exactly the VAT that is left,
 * allowing for the rounding of the bill's own lines too. A note given no VAT is left alone.
 */
export function noteVatOnBill(
  left: { net: number; vat: number; lines?: number }, note: { net: number; vat: number }, lines: number,
): number {
  const cents = (rand: number) => Math.round(rand * 100);
  const cap = cents(left.vat);
  const over = cents(note.vat) - cap;
  const lastOfNet = cents(note.net) === cents(left.net);
  const allowance = lastOfNet ? lines + (left.lines ?? 0) : lines;
  const takesWhatIsLeft = note.vat > 0 && over !== 0 && Math.abs(over) <= allowance && (over > 0 || lastOfNet);
  return takesWhatIsLeft ? cap / 100 : note.vat;
}
