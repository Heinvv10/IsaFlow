/**
 * Bank statement CSV import: check the amounts against the balances in the file. Pure: no DB, no clock.
 *
 * It reads what the parser read (BankCsvParseResult.csvRead) over the whole file and answers one of:
 *  - refused (StatementNotImportableError): a line that is neither a transaction, a named balance or total line nor
 *    plainly text; an amount cell that cannot be taken as printed; or balances that do not join;
 *  - `unchecked`: the balances give no verdict, so the file is imported and nothing is posted from it;
 *  - otherwise the file is checked: the chain of balances fits in file order, or in exact reverse order.
 * The rows it answers with are the rows to store: a dated line with no amount and no balance becomes a row error.
 */
import { parseAmount } from '../../utils/bankCsvParserUtils';
import { journalDayWindowError } from '../../utils/journalDateWindow';
import type { BankCsvParseResult, CsvRead } from '../../types/bankParse.types';
import { StatementNotImportableError } from './bankStatementImportErrors';
import { toCents } from './bankStatementBalances';

const AGAIN = 'Export the full statement from the bank again and import that file unchanged,'
  + ' or import the OFX file from your bank instead.';
const FIRST_LINE_NOTE = 'The first line could not be checked, because the file has no opening balance.';
const UNCHECKED_NOTE = 'The amounts could not be checked against balances, so nothing was posted automatically.';
const TWO_ACCOUNTS = 'This file seems to hold more than one account. Import the statement of one account at a time.';

/** A plain number as the parsers read it in full. No part of it can match the same text two ways at length. */
const PLAIN = /^[+-]?[\s\u00A0]*(?:(?:(?:\d{1,3}(?:[\s\u00A0,]\d{3})+|\d+)(?:\.\d{1,2}0*|,\d{2})?)|\.\d{1,2}0*)$/;
/** A figure and its decimals. One class before the point, so there is one way to match. */
const DECIMALS = /^[+\-\d\s\u00A0,]*\.(\d+)$/;
/** No amount or balance is longer: such a cell is unreadable, and no pattern runs on it. */
const LONGEST_FIGURE = 40;
/** Looks like money, readable or not. */
const MONEYISH = /^[\sRZA$()+.,-]*\d[\d\s.,()+-]*(?:dr|cr)?\.?$/i;
const TOTAL_LINE = /^totals?\b/i;
const BALANCE_LINE = /^(?:(opening|closing|available) balance|(?:balance )?(brought|carried) forward)\b/i;
const BALANCE_NAME = /balance|saldo/i;

const refuse = (what: string): never => { throw new StatementNotImportableError(`${what} ${AGAIN}`); };
const bare = (cell = '') => {
  if (cell.length > LONGEST_FIGURE) return cell;
  const text = cell.replace(/^["']|["']$/g, '').trim();
  return text === '-' ? '' : text;
};
const fitsFigure = (text: string, pattern: RegExp) => text.length <= LONGEST_FIGURE && pattern.test(text);
const tooFine = (text: string) => /[1-9]/.test(DECIMALS.exec(text)?.[1]?.slice(2) ?? '');
const quoted = (text: string) => `"${text.slice(0, 30)}"`;

/** The column whose header names it as a balance; null when the file has none, or the layout reads another column. */
function balanceColumn(read: CsvRead): number | null {
  const header = (read.lines[read.header] ?? []).map((c) => c.toLowerCase());
  const named = header.flatMap((c, i) => (BALANCE_NAME.test(c) ? [i] : []));
  const best = named.find((i) => !header[i]!.includes('available')) ?? named[0];
  if (!read.positional) return read.balanceColumn ?? best ?? null;
  const at = read.balanceColumn;
  if (at === null || !named.includes(at)) return null;
  return header[at]!.includes('available') && best !== at ? null : at;
}

/** Fixed-position layouts: false when an amount column name is not recognised; refused when it is in another position. */
function namesMatch(read: CsvRead): boolean {
  const header = read.lines[read.header];
  if (!header) return false;
  const [first, second] = read.amountColumns;
  const want: Array<[number, RegExp]> = second === undefined
    ? [[first!, /amount/i]]
    : [[first!, /debit|money out|withdraw/i], [second, /credit|money in|deposit/i]];
  const wrong = want.filter(([i, name]) => !name.test(header[i] ?? ''));
  if (wrong.some(([, name]) => header.some((c) => name.test(c)))) refuse('The columns in this file are not in the order this bank layout reads them.');
  return wrong.length === 0;
}

function checkAmountCells(read: CsvRead, fields: string[], line: number): void {
  const cells = read.amountColumns.map((c) => bare(fields[c]));
  const bad = cells.find((c) => c !== '' && !fitsFigure(c, PLAIN));
  if (bad !== undefined) refuse(`Line ${line}: the amount ${quoted(bad)} is not a plain number.`);
  if (cells.length < 2) return;
  const [debit, credit] = cells.map((c) => parseAmount(c) ?? 0);
  if ((debit !== 0 && credit !== 0) || debit! < 0 || credit! < 0) {
    refuse(`Line ${line} has a debit and a credit, or a negative one.`);
  }
}

/** One step of the file: cents moved, and the balance printed after it. */
interface Entry { cents: number; balance: number | null; day: string; line: number }

/** Every line of the file is a transaction, a named line, a header, title or footer, or a refusal. */
function readLines(result: BankCsvParseResult, read: CsvRead, csv: string, column: number | null) {
  const text = csv.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lead = Math.max(text.split('\n').findIndex((l) => l.trim() !== ''), 0);
  const raw = text.trim().split('\n'); // as parseCsvLines splits it
  const header = read.lines[read.header];
  const transactions = new Map(read.txLines.map((line, k) => [line, k]));
  const errors = new Map(result.errors.map((e) => [e.row - 1, e.error]));
  const found = {
    entries: [] as Entry[], opening: [] as number[], closing: [] as number[], accounts: new Set<string>(),
    noAmount: new Map<number, number | null>(), // line -> the parser's transaction on it, when it made one
    unreadable: false, // a balance cell that is not a plain number
  };

  const balanceOf = (fields: string[], line: number): number | null => {
    const cell = column === null ? '' : bare(fields[column]);
    if (cell === '') return null;
    if (fitsFigure(cell, PLAIN)) return toCents(parseAmount(cell));
    if (cell.length <= LONGEST_FIGURE && tooFine(cell)) refuse(`Line ${line}: the balance ${quoted(cell)} has more than two decimals.`);
    found.unreadable = true;
    return null;
  };

  read.lines.forEach((fields, i) => {
    const line = i + 1 + lead;
    if (i === read.header || fields.every((c) => c === '')) return;
    const k = transactions.get(i);
    const date = read.date(fields[read.dateColumn] ?? '');
    const blank = read.amountColumns.every((c) => bare(fields[c]) === '');
    const oddQuote = (raw[i] ?? '').split('"').length % 2 === 0;
    if (k === undefined && fields.some((c) => /\bacc(?:ount|t)?\b/i.test(c))) {
      const number = /\d{5,}/.exec(fields.join(' '))?.[0];
      if (number) found.accounts.add(number);
    }
    if (header && date !== null && i > read.header && fields.slice(header.length).some((c) => bare(c) !== '')) {
      refuse(`Line ${line} has more cells than the header names.`);
    }

    if (k !== undefined) {
      checkAmountCells(read, fields, line);
      const tx = result.transactions[k]!;
      const day = String(tx.transactionDate).split(/[T ]/)[0]!; // a time after the day changes nothing
      const outside = journalDayWindowError(day); // any year: a row the import step would drop is not checked round
      if (outside) refuse(`Line ${line}: ${outside.slice(0, 80)}.`);
      const balance = balanceOf(fields, line);
      if (blank && balance === null) found.noAmount.set(i, k);
      else found.entries.push({ cents: toCents(tx.amount)!, balance, day, line });
      return;
    }

    const error = errors.get(i);
    const unread = `Line ${line} could not be read${error ? ` (${error.slice(0, 60)})` : ''}.`;
    // Skipped by the parser without an error: none of those lines may be one it could have imported.
    if (error === undefined && date !== null && !blank && fields.length >= read.minCells) {
      refuse(`Line ${line} looks like a transaction but would be left out.`);
    }
    if (i < read.header) { // titles and summaries above the header
      if (error !== undefined && fields.length >= read.minCells
        && (date !== null || read.amountColumns.some((c) => fitsFigure(fields[c] ?? '', MONEYISH)))) refuse(unread);
      return;
    }
    const label = fields.map((c) => BALANCE_LINE.exec(c)).find(Boolean);
    const kind = (label?.[1] ?? label?.[2])?.toLowerCase();

    if (date === null) { // a repeated header or a page line carries no figure, so it passes here
      if (kind) {
        const balance = balanceOf(fields, line);
        if (balance === null || kind === 'available') return;
        (kind === 'opening' || kind === 'brought' ? found.opening : found.closing).push(balance);
      } else if (!fields.some((c) => TOTAL_LINE.test(c))) {
        const figures = [...read.amountColumns, ...(read.balanceColumn === null ? [] : [read.balanceColumn]), ...(column === null ? [] : [column])];
        if (oddQuote || figures.some((c) => fitsFigure(bare(fields[c]), MONEYISH))) refuse(unread);
      }
      return;
    }
    if (!blank || oddQuote) refuse(unread);
    if (kind === 'available') return;
    const balance = balanceOf(fields, line);
    if (balance === null) found.noAmount.set(i, null);
    else found.entries.push({ cents: 0, balance, day: date, line });
  });
  return found;
}

/** The chain in the order given: each balance must follow from the one before it. */
function walk(order: Entry[], sign: number) {
  const misfits: number[] = [];
  let sum = 0, size = 0, firstSize = 0, balances = 0, opening = 0, closing = 0;
  order.forEach((e, i) => {
    sum += e.cents;
    size++;
    if (e.balance === null) return;
    if (balances++ === 0) { firstSize = size; opening = e.balance - sign * sum; }
    else if (e.balance - sign * sum !== closing) misfits.push(i);
    closing = e.balance;
    sum = 0;
    size = 0;
  });
  // `loose`: lines before the first balance or after the last one are held to nothing.
  return { order, balances, misfits, opening, closing, loose: firstSize > 1 || size > 0, trailing: size > 0 };
}

/** Each day as one step, in any order within the day: -1 when the days join, else where the first day that does not starts. */
function failingDay(order: Entry[], sign: number): number {
  let closes: Set<number> | null = null; // what the last day that printed could have closed at
  let moved = 0; // cents since then
  for (let start = 0, end = 0; start < order.length; start = end) {
    let sum = 0;
    let gaps = false;
    const printed = new Set<number>();
    for (end = start; end < order.length && order[end]!.day === order[start]!.day; end++) {
      const { cents, balance } = order[end]!;
      sum += cents;
      if (balance === null) gaps = true;
      else printed.add(balance);
    }
    moved += sign * sum;
    if (printed.size === 0) continue;
    // Per day, work in proportion to that day's lines, whatever the size of `closes`.
    const met: number[] = closes === null ? [] : [...printed].map((b) => b - moved).filter((c) => closes!.has(c));
    if (met.length > 0) closes = new Set(met);
    else if (closes === null) {
      if (!gaps) { closes = printed; moved = 0; }
    } else if (!gaps) return start; // with a blank balance, the day's close may be one that is not printed
  }
  return -1;
}

/** A chain that does not fit but still gives no verdict: reordered days, an amount owed, or pending lines at 0.00. */
function noVerdict(order: Entry[]): boolean {
  const joins = (part: Entry[], sign: number) => walk(part, sign).misfits.length === 0 || failingDay(part, sign) === -1;
  if (joins(order, 1) || joins(order, -1)) return true;
  let k = order.length;
  while (k > 0 && !order[k - 1]!.balance) k--; // 0.00 or blank, at the newest end
  return k > 0 && order.slice(k).some((e) => e.balance === 0) && joins(order.slice(0, k), 1);
}

type Verdict = Partial<Pick<BankCsvParseResult, 'transactions' | 'errors' | 'unchecked' | 'checkNote'>>;

export function checkStatementAmounts(result: BankCsvParseResult, csv = ''): Verdict {
  const read = result.csvRead;
  if (!read) return {};
  const column = balanceColumn(read);
  const { entries, opening, closing, accounts, noAmount, unreadable } = readLines(result, read, csv, column);
  if (result.transactions.length === 0 && noAmount.size === 0) return {}; // an empty period: nothing to check

  const dropped = new Set([...noAmount.values()]);
  const reported = new Set(result.errors.map((e) => e.row));
  const rows: Verdict = noAmount.size === 0 ? {} : {
    transactions: result.transactions.filter((_, k) => !dropped.has(k)),
    errors: [...result.errors, ...[...noAmount.keys()].filter((i) => !reported.has(i + 1))
      .map((i) => ({ row: i + 1, error: 'No amount' }))],
  };
  if (rows.transactions?.length === 0 && result.transactions.length > 0) refuse('No line in this file has an amount.');
  const unchecked: Verdict = { ...rows, unchecked: true, checkNote: UNCHECKED_NOTE };
  const named = !read.positional || namesMatch(read);
  if (entries.length === 0) return unchecked;

  // Which end is the oldest, from the first and last dates; either when they are the same day.
  const first = entries[0]!.day;
  const last = entries[entries.length - 1]!.day;
  const reversed = [...entries].reverse();
  const orders = first < last ? [entries] : first > last ? [reversed] : [entries, reversed];
  const walks = orders.map((order) => walk(order, 1));
  if (walks[0]!.balances < 2) return unchecked;
  const fit = walks.find((w) => w.misfits.length === 0);
  if (!fit) {
    if (orders.some(noVerdict)) return unchecked;
    if (accounts.size > 1) throw new StatementNotImportableError(TWO_ACCOUNTS);
    const [{ order, misfits }] = walks as [ReturnType<typeof walk>];
    const from = failingDay(order, 1); // a reordered day before it is not the line to name
    refuse(`The balances do not add up at line ${order[misfits.find((i) => i >= from) ?? misfits[0]!]!.line}.`);
  }
  const { order, loose, trailing } = fit!;
  // A balance printed left of the amount is never a clean check; nor is one that an opening or closing line denies.
  const leftOfAmount = column !== null && read.amountColumns.some((c) => c > column);
  const denied = opening.some((b) => b !== fit!.opening) || closing.some((b) => trailing || b !== fit!.closing);
  if (!named || result.balancesUnverifiable || unreadable || loose || leftOfAmount || denied || noAmount.size > 0) return unchecked;
  return order[0]!.cents === 0 || opening.length > 0 ? {} : { checkNote: FIRST_LINE_NOTE };
}
