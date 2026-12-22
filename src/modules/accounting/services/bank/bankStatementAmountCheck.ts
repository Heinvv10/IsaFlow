/**
 * Bank statement CSV import: check the amounts against the balances in the file. Pure: no DB, no clock.
 *
 * It reads only what the parser itself read (BankCsvParseResult.csvRead), over the whole file, and answers one of:
 *  - refused (StatementNotImportableError): a line or an amount cell that cannot be taken as printed, an amount column
 *    that is not where a fixed-position layout reads it, or balances that do not join;
 *  - `unchecked`: the balances give no verdict, so the file is imported and nothing is posted from it;
 *  - otherwise the file is checked, with `checkNote` when its oldest line has no balance before it to check against.
 */
import { isNoiseRow, parseAmount } from '../../utils/bankCsvParserUtils';
import { parsedDayWindowError } from '../../utils/journalDateWindow';
import type { BankCsvParseResult, CsvRead } from '../../types/bankParse.types';
import { StatementNotImportableError } from './bankStatementImportErrors';
import { toCents } from './bankStatementBalances';

const AGAIN = 'Export the full statement from the bank again and import that file unchanged.';
const FIRST_LINE_NOTE = 'The first line could not be checked, because the file has no opening balance.';
/** A plain number as the parsers read it in full. No part of it can match the same text two ways at length. */
const PLAIN = /^[+-]?(?:(?:\d{1,3}(?:[\s\u00A0,]\d{3})+|\d+)(?:\.\d{1,2}0*|,\d{2})?|\.\d{1,2})$/;
/** Looks like money, readable or not. */
const MONEYISH = /^[\sR$()+-]*\d[\d\s.,()-]*$/;

const refuse = (what: string): never => { throw new StatementNotImportableError(`${what} ${AGAIN}`); };
const bare = (cell: string | undefined) => (cell ?? '').replace(/^["']|["']$/g, '').trim();
const quoted = (text: string) => `"${text.slice(0, 30)}"`;

/** Fixed-position layouts: false when a column name is not recognised; refused when it is in another position. */
function namesMatch(read: CsvRead): boolean {
  const header = read.lines[read.header];
  if (!header) return false;
  const [first, second] = read.amountColumns;
  const want: Array<[number, RegExp]> = second === undefined
    ? [[first!, /amount/i]]
    : [[first!, /debit|money out|withdraw/i], [second, /credit|money in|deposit/i]];
  if (read.balanceColumn !== null && header.some((c) => /balance/i.test(c))) want.push([read.balanceColumn, /balance/i]);
  const wrong = want.filter(([i, name]) => !name.test(header[i] ?? ''));
  if (wrong.some(([, name]) => header.some((c) => name.test(c)))) refuse('The columns in this file are not in the order this bank layout reads them.');
  return wrong.length === 0;
}

function checkAmountCells(read: CsvRead, fields: string[], line: number): void {
  const cells = read.amountColumns.map((c) => bare(fields[c]));
  const bad = cells.find((c) => c !== '' && !PLAIN.test(c));
  if (bad !== undefined) refuse(`Line ${line}: the amount ${quoted(bad)} is not a plain number.`);
  if (cells.length < 2) return;
  const [debit, credit] = cells.map((c) => parseAmount(c) ?? 0);
  if ((debit !== 0 && credit !== 0) || debit! < 0 || credit! < 0) {
    refuse(`Line ${line} has a debit and a credit, or a negative one.`);
  }
}

/** One balance-carrying step of the file: cents moved, and the balance printed after it. */
interface Entry { cents: number; balance: number | null; day: string; line: number }

/** Every line of the file is a transaction, a balance line, a header, title or footer, or a refusal. */
function readEntries(result: BankCsvParseResult, read: CsvRead): Entry[] {
  const transactions = new Map(read.txLines.map((line, k) => [line, result.transactions[k]!]));
  const errors = new Map(result.errors.map((e) => [e.row - 1, e.error]));
  const entries: Entry[] = [];
  read.lines.forEach((fields, i) => {
    const tx = transactions.get(i);
    if (tx) {
      checkAmountCells(read, fields, i + 1);
      const outside = parsedDayWindowError(String(tx.transactionDate).slice(0, 10)); // a time after the day changes nothing
      if (outside) refuse(`Line ${i + 1}: ${outside.slice(0, 80)}.`);
      entries.push({ cents: toCents(tx.amount)!, balance: toCents(tx.balance), day: tx.transactionDate, line: i + 1 });
      return;
    }
    const day = read.date(fields[read.dateColumn] ?? '');
    const blank = read.amountColumns.every((c) => bare(fields[c]) === '');
    const error = errors.get(i);
    if (error === undefined) {
      // Skipped as a header, title or total: none of those is a line the parser could have imported.
      const importable = day !== null && !blank && fields.length >= read.minCells;
      if (importable && (i < read.from || isNoiseRow(fields))) refuse(`Line ${i + 1} looks like a transaction but would be left out.`);
      return;
    }
    if (i < read.header && fields.length < read.minCells) return; // a short summary line above the header
    const balance = read.balanceColumn === null ? '' : bare(fields[read.balanceColumn]);
    if (day !== null && blank && PLAIN.test(balance)) {
      entries.push({ cents: 0, balance: toCents(parseAmount(balance)), day, line: i + 1 });
    } else if (day !== null || read.amountColumns.some((c) => MONEYISH.test(fields[c] ?? ''))) {
      refuse(`Line ${i + 1} could not be read (${error.slice(0, 60)}).`);
    }
  });
  return entries;
}

/** True when the (balance before, balance after) steps form one connected path, whatever order they are listed in. */
function onePath(steps: Array<[number, number]>): boolean {
  const degree = new Map<number, number>();
  const parent = new Map<number, number>();
  const root = (x: number): number => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)!)!);
      x = parent.get(x)!;
    }
    return x;
  };
  for (const [from, to] of steps) {
    for (const x of [from, to]) if (!parent.has(x)) parent.set(x, x);
    degree.set(from, (degree.get(from) ?? 0) + 1);
    degree.set(to, (degree.get(to) ?? 0) - 1);
    parent.set(root(from), root(to));
  }
  const odd = [...degree.values()].filter((d) => d !== 0);
  if (odd.length > 0 && !(odd.length === 2 && odd.includes(1) && odd.includes(-1))) return false;
  return new Set([...parent.keys()].map(root)).size === 1;
}

/** Lines without a balance are added into the next line that has one. */
function segments(entries: Entry[]) {
  const out: Array<{ balance: number; sum: number; size: number; line: number }> = [];
  let sum = 0;
  let size = 0;
  for (const e of entries) {
    sum += e.cents;
    size++;
    if (e.balance === null) continue;
    out.push({ balance: e.balance, sum, size, line: e.line });
    sum = 0;
    size = 0;
  }
  return { out, trailing: size };
}

/** For an export that prints one balance per day, on one row or on all of them: each day is one step. */
function daysJoin(entries: Entry[], sign: number): boolean {
  const days = new Map<string, { sum: number; balances: Set<number> }>();
  for (const e of entries) {
    const day = days.get(e.day) ?? { sum: 0, balances: new Set<number>() };
    day.sum += e.cents;
    if (e.balance !== null) day.balances.add(e.balance);
    days.set(e.day, day);
  }
  const all = [...days.values()];
  return all.length > 1 && all.every((d) => d.balances.size === 1)
    && onePath(all.map((d) => { const [b] = d.balances; return [b! - sign * d.sum, b!]; }));
}

/** 'none': under two balances. 'gap': they do not join. 'ends': they join, with lines at one end left over. */
function fit(entries: Entry[], sign: number): 'none' | 'gap' | 'ends' | 'joins' {
  const { out, trailing } = segments(entries);
  if (out.length < 2) return 'none';
  if (onePath(out.map((s) => [s.balance - sign * s.sum, s.balance]))) return trailing === 0 && out[0]!.size === 1 ? 'joins' : 'ends';
  return daysJoin(entries, sign) ? 'joins' : 'gap';
}

export function checkStatementAmounts(result: BankCsvParseResult): { unchecked?: true; checkNote?: string } {
  const read = result.csvRead;
  if (!read) return {};
  const entries = readEntries(result, read);
  if (entries.length === 0) return {}; // an empty period: there is nothing to check
  const named = !read.positional || namesMatch(read);

  // Chronological order, taken from the first and last dates; both ways when they are the same day.
  const first = entries[0]!.day;
  const last = entries[entries.length - 1]!.day;
  const reversed = [...entries].reverse();
  const orders = first < last ? [entries] : first > last ? [reversed] : [entries, reversed];
  const fits = orders.map((order) => fit(order, 1));
  if (fits.every((f) => f === 'none')) return { unchecked: true };
  const at = fits.findIndex((f) => f === 'joins' || f === 'ends');
  if (at === -1) {
    // A balance that runs the other way (an amount owed) is no verdict, not a mismatch.
    if (orders.some((order) => ['joins', 'ends'].includes(fit(order, -1)))) return { unchecked: true };
    const { out } = segments(orders[0]!);
    const i = out.findIndex((s, k) => k > 0 && s.balance - out[k - 1]!.balance !== s.sum);
    refuse(`The balances do not add up between line ${out[i - 1]!.line} and line ${out[i]!.line}.`);
  }
  // A balance printed left of the amount is never a clean check.
  const leftOfAmount = read.balanceColumn !== null && read.amountColumns.some((c) => c > read.balanceColumn!);
  if (!named || result.balancesUnverifiable || fits[at] === 'ends' || leftOfAmount) return { unchecked: true };
  return orders[at]![0]!.cents === 0 ? {} : { checkNote: FIRST_LINE_NOTE };
}
