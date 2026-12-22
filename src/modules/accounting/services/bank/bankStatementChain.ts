/**
 * The chain of balances of one statement, for bankStatementAmountCheck: whether each printed balance follows from the
 * one before it, and whether a chain that does not is still no proof of a wrong amount. Pure.
 */
/** One transaction of the file: cents moved, the balance printed after it, and its place among the parser's rows. */
export interface Entry { cents: number; balance: number | null; day: string; line: number; tx: number }
export type Step = Entry & { balance: number };

/** The chain in the order given: each balance must follow from the one before it. */
export function walk(order: Step[]) {
  const misfits: number[] = [];
  order.forEach((e, i) => { if (i > 0 && e.balance - e.cents !== order[i - 1]!.balance) misfits.push(i); });
  return { order, misfits, opening: order[0]!.balance - order[0]!.cents, closing: order[order.length - 1]!.balance };
}

/** Newest first by every date: they never rise, and fall at least once. */
export const datesOnlyFall = (order: Step[]) => order[0]!.day > order[order.length - 1]!.day
  && order.every((e, i) => i === 0 || e.day <= order[i - 1]!.day);

/** A dated line with no amount that prints a balance: an interest rate, say. `at`: how many transactions stood above it. */
export interface Note { balance: number; at: number; line: number }

/**
 * The first of those lines that does not restate the balance before it: the one above in a file that runs as printed,
 * the one below in a file that runs newest first. When neither the amounts nor an opening line say which, none does.
 */
export function unrestated(notes: Note[], entries: Entry[], opening: Array<{ balance: number; at: number }>): Note | undefined {
  const steps = entries.every((e) => e.balance !== null) ? entries as Step[] : [];
  const fits = (order: Step[], wrongEnd: number) => !opening.some((o) => o.at === wrongEnd) && walk(order).misfits.length === 0;
  const ahead = steps.length > 0 && fits(steps, steps.length);
  const back = steps.length > 0 && fits([...steps].reverse(), 0);
  const above = ahead && !back && !datesOnlyFall(steps);
  const below = back && !ahead && steps[0]!.day >= steps[steps.length - 1]!.day;
  const openedAt = new Map<number, number>(); // the first opening balance at each position
  for (const o of opening) if (!openedAt.has(o.at)) openedAt.set(o.at, o.balance);
  return notes.find((n) => {
    if (!above && !below) return true;
    const neighbour = entries[above ? n.at - 1 : n.at];
    return (neighbour ? neighbour.balance : openedAt.get(n.at)) !== n.balance;
  });
}

/**
 * Each day as one step, in any order within the day: -1 when the days join, else where the first day that does not
 * starts. A day joins when one of its balances is a close of the day before plus what the day moved.
 */
export function failingDay(order: Step[], sign: number): number {
  let closes: Set<number> | null = null; // what the day before could have closed at
  for (let start = 0, end = 0; start < order.length; start = end) {
    let sum = 0;
    const printed = new Set<number>();
    for (end = start; end < order.length && order[end]!.day === order[start]!.day; end++) {
      sum += order[end]!.cents;
      printed.add(order[end]!.balance);
    }
    // Work in proportion to this day's lines, whatever the size of `closes`.
    const met: number[] = [...printed].filter((b) => closes === null || closes.has(b - sign * sum));
    if (met.length === 0) return start;
    closes = new Set(met);
  }
  return -1;
}

/** A chain that does not fit but still gives no verdict: reordered days, an amount owed, or pending lines at 0.00. */
export function noVerdict(order: Step[]): boolean {
  const joins = (part: Step[], sign: number) => failingDay(part, sign) === -1;
  if (joins(order, 1) || joins(order, -1)) return true;
  let k = order.length;
  while (k > 0 && order[k - 1]!.balance === 0) k--; // pending lines, at the newest end
  return k > 0 && k < order.length && joins(order.slice(0, k), 1);
}
