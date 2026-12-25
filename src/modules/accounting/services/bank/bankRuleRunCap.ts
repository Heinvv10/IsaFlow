/**
 * One rule run posts at most this many lines that can pay a supplier bill. The run holds its suppliers' bills and the
 * journal number until it ends, and another request waits only 5 s for them. The lines left are counted and the next run
 * takes them. Only posted lines count, so lines that can never post do not hold the others back.
 */
export const MAX_BILL_LINES_PER_RUN = 100;

/** `paying`: the lines the pre-lock found an open bill for (preLockSweepSupplierPayments). */
export function billLineCap(paying: ReadonlySet<string>) {
  let posted = 0;
  const left = new Set<string>(); // a line two rules match counts once
  return {
    /** True when the line is left for the next run. */
    leaves(lineId: string): boolean {
      if (posted < MAX_BILL_LINES_PER_RUN || !paying.has(lineId.toLowerCase())) return false;
      left.add(lineId);
      return true;
    },
    count(lineId: string): void {
      if (paying.has(lineId.toLowerCase())) posted++;
    },
    get left(): number { return left.size; },
  };
}
