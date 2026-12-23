/**
 * Bank statement CSV import: check the amounts against the balances in the file. Pure: no DB, no clock.
 *
 * It reads what the parser read (BankCsvParseResult.csvRead) over the whole file and answers one of:
 *  - refused (StatementNotImportableError): a dated line that cannot be read, an amount that cannot be taken as
 *    printed, or balances that contradict the amounts in file order and in reverse;
 *  - `unchecked`: there is doubt, so the file is imported and nothing is posted from it;
 *  - otherwise the file is checked. Without an opening line the oldest line is marked `noAutoPost`.
 * The rows it answers with are the rows to store: a dated line with no amount and no description becomes a row error.
 * A described one must restate the balance before it (the file is then `unchecked`), or the file is refused.
 */
import { dropResidue, isRunningBalanceName, parseAmount } from '../../utils/bankCsvParserUtils';
import { journalDayWindowError } from '../../utils/journalDateWindow';
import type { BankCsvParseResult, CsvRead } from '../../types/bankParse.types';
import { StatementNotImportableError } from './bankStatementImportErrors';
import { toCents } from './bankStatementBalances';
import { datesOnlyFall, failingDay, noVerdict, unrestated, walk, type Entry, type Note, type Step } from './bankStatementChain';

const AGAIN = 'Export the full statement from the bank again and import that file unchanged,'
  + ' or import the OFX file from your bank instead.';
const UNCHECKED_NOTE = 'The amounts could not be checked against balances, so nothing was posted automatically.';
const TWO_ACCOUNTS = 'This file seems to hold more than one account. Import the statement of one account at a time.';
const oldestLineNote = (line: number) => `Line ${line} could not be checked, because the file has no opening balance.`
  + ' This import does not post it automatically.';
/** The same note, before anything is imported. */
export const beforeImport = (note: string) => note.replace('nothing was posted', 'nothing will be posted').replace('does not post', 'will not post');

/** A plain number as the parsers read it in full. No part of it can match the same text two ways at length. */
export const PLAIN = /^[+-]?[\s\u00A0]*(?:(?:(?:\d{1,3}(?:[\s\u00A0,]\d{3})+|\d+)(?:\.\d{1,2}0*|,\d{2})?)|\.\d{1,2}0*)$/;
/** A figure and its decimals. One class before the point, so there is one way to match. */
const DECIMALS = /^[+\-\d\s\u00A0,]*\.(\d+)$/;
/** A figure printed with cents. */
const WITH_CENTS = /^[+\-R\s\u00A0]*\d[\d\s\u00A0,]*\.\d{2}$/;
/** No amount or balance is longer: such a cell is unreadable, and no pattern runs on it. */
const LONGEST_FIGURE = 40;
/** Looks like money, readable or not. */
const MONEYISH = /^[\sRZA$()+.,-]*\d[\d\s.,()+-]*(?:dr|cr)?\.?$/i;
const LONG_NUMBER = /^\d{9,}$/;
const DATE_LIKE = /^\d{1,5}([-/.])\d{1,2}\1\d{1,5}$/;
/** Labels are whole cells: a merchant name that holds one of these words is not one. */
const TOTAL_LABEL = /^(?:totals?|total (?:debits?|credits?|transactions)):?$/i;
const OPENING_LABEL = /^(?:(?:statement )?opening balance|opening bal|previous balance|(?:balance |bal )?brought forward|balance b\/f)\s*:?$/i;
const CLOSING_LABEL = /^(?:closing balance|(?:balance )?carried forward)\s*:?$/i;
const AVAILABLE_LABEL = /^available (?:balance|funds)\s*:?$/i;
export const SHORT_FORWARD = /^(?:(?:balance )?c\/f|b\/f)$/i;
const TEXT_NAME = /^(?:description.*|narrative|details|.*ref(?:erence)?(?: no| number)?)?$/i;

const refuse = (what: string): never => { throw new StatementNotImportableError(`${what} ${AGAIN}`); };
const refuseNoAmount = (line: number): never => {
  throw new StatementNotImportableError(`Line ${line} has a date and a description but no amount. If it is not a transaction,`
    + ' delete that line from the file and import it again. Otherwise export the statement from your bank again.');
};
export const bare = (cell = '') => {
  if (cell.length > LONGEST_FIGURE) return cell;
  const text = cell.replace(/^["']|["']$/g, '').trim();
  return text === '-' ? '' : dropResidue(text);
};
export const fitsFigure = (text: string, pattern: RegExp) => text.length <= LONGEST_FIGURE && pattern.test(text);
const tooFine = (text: string) => /[1-9]/.test(DECIMALS.exec(text)?.[1]?.slice(2) ?? '');
const quoted = (text: string) => `"${text.slice(0, 30)}"`;
export const labelOf = (text: string) => (OPENING_LABEL.test(text) ? 'opening' : CLOSING_LABEL.test(text) ? 'closing'
  : AVAILABLE_LABEL.test(text) ? 'available' : undefined);

/** The column whose header names it as a running balance; null when there is none, or the layout reads another one. */
export function balanceColumn(read: CsvRead): number | null {
  const header = read.lines[read.header] ?? [];
  const running = (i: number) => isRunningBalanceName(header[i] ?? '');
  if (read.positional) return read.balanceColumn !== null && running(read.balanceColumn) ? read.balanceColumn : null;
  const named = header.findIndex((_, i) => running(i));
  return read.balanceColumn ?? (named === -1 ? null : named);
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

/** A total line is its label and figures under the amounts; a repeated header or a page line carries no figure. */
export function isTotalLine(fields: string[], read: CsvRead, column: number | null): boolean {
  const total = fields.findIndex((c) => TOTAL_LABEL.test(c));
  if (total === -1 || (read.descriptionColumns.includes(total) && column !== null && bare(fields[column]) !== '')) return false;
  return fields.every((c, j) => j === total || bare(c) === '' || ([...read.amountColumns, column].includes(j) && fitsFigure(bare(c), MONEYISH)));
}

/** Every line of the file is a transaction, a named line, a header, title or footer, or a refusal. */
function readLines(result: BankCsvParseResult, read: CsvRead, csv: string, column: number | null) {
  const text = csv.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lead = Math.max(text.split('\n').findIndex((l) => l.trim() !== ''), 0);
  const raw = text.trim().split('\n'); // as parseCsvLines splits it
  const header = read.lines[read.header];
  const transactions = new Map(read.txLines.map((line, k) => [line, k]));
  const errors = new Map(result.errors.map((e) => [e.row - 1, e.error]));
  const descriptions = new Set(read.descriptionColumns);
  const figureColumns = [...read.amountColumns, column];
  let lastNamed = (header?.length ?? 0) - 1;
  while (lastNamed > 0 && header![lastNamed] === '') lastNamed--;
  // The column after the balance: a figure there may be the rest of a line that moved one column on.
  const after = column === null || read.amountColumns.includes(column + 1) ? null : column + 1;
  const textAfter = after !== null && TEXT_NAME.test(header?.[after] ?? '');
  const found = {
    entries: [] as Entry[], closing: [] as number[], accounts: new Set<string>(),
    opening: [] as Array<{ balance: number; at: number }>, // `at`: how many transactions stood above it
    noAmount: new Map<number, number | null>(), // line -> the parser's transaction on it, when it made one
    notes: [] as Note[], // described lines with no amount: judged once the direction is known
    doubt: false, // something on a line leaves its figures uncertain
  };

  const toBalance = (cell: string, line: number): number | null => {
    if (cell === '') return null;
    if (fitsFigure(cell, PLAIN)) return toCents(parseAmount(cell));
    if (cell.length <= LONGEST_FIGURE && tooFine(cell)) refuse(`Line ${line}: the balance ${quoted(cell)} has more than two decimals.`);
    found.doubt = true;
    return null;
  };
  const isFigure = (cell: string) => read.date(cell) === null && !DATE_LIKE.test(cell) && fitsFigure(bare(cell), MONEYISH);
  const balanceOf = (fields: string[], line: number) => toBalance(column === null ? '' : bare(fields[column]), line);
  const anchor = (kind: string, balance: number) => {
    if (kind === 'opening') found.opening.push({ balance, at: found.entries.length });
    else found.closing.push(balance);
  };
  /** A named balance line without a date: its one figure is that balance. */
  const named = (fields: string[], at: number, line: number) => {
    const figures = fields.filter((c, j) => j !== at && isFigure(c));
    const kind = labelOf(fields[at]!)!;
    if (figures.length > 1) found.doubt = true;
    else if (kind !== 'available') {
      const balance = toBalance(bare(figures[0]), line);
      if (balance !== null) anchor(kind, balance);
    }
  };

  read.lines.forEach((fields, i) => {
    const line = i + 1 + lead;
    if (i === read.header || fields.every((c) => c === '')) return;
    const k = transactions.get(i);
    const date = read.date(fields[read.dateColumn] ?? '');
    const blank = read.amountColumns.every((c) => bare(fields[c]) === '');
    const oddQuote = (raw[i] ?? '').split('"').length % 2 === 0;
    const description = () => fields.filter((c, j) => c !== '' && descriptions.has(j)).join(' ');
    if (k === undefined && fields.some((c) => /\bacc(?:ount|t)?\b/i.test(c))) {
      const number = /\d{5,}/.exec(fields.join(' '))?.[0];
      if (number) found.accounts.add(number);
    }
    if (header && date !== null && i > read.header && fields.slice(header.length).some((c) => bare(c) !== '')) {
      // A comma in a last text column is harmless. A figure or nothing there is how an unquoted thousands comma looks.
      // A long whole number is a phone or account number, not a figure.
      const end = fields[lastNamed] ?? '';
      const words = LONG_NUMBER.test(bare(end)) || (/[a-z]/i.test(end) && !isFigure(end));
      if (!words) refuse(`Line ${line} has more cells than the header names.`);
      found.doubt = true;
    }
    /** A dated line without an amount: an opening or closing line, or one with nothing to say. */
    const noAmount = () => {
      const said = description();
      const kind = labelOf(said);
      if ((!kind || kind === 'available') && said !== '' && !SHORT_FORWARD.test(said)) {
        const printed = balanceOf(fields, line);
        if (printed === null) refuseNoAmount(line);
        found.notes.push({ balance: printed!, at: found.entries.length, line });
        found.doubt = true; // stored as the parser read it, and nothing is posted
        return;
      }
      const balance = kind ? balanceOf(fields, line) : null;
      if (balance !== null) anchor(kind!, balance);
      else if (kind && k !== undefined) found.doubt = true; // stored as the parser read it
      else found.noAmount.set(i, k ?? null);
    };

    if (k !== undefined) {
      checkAmountCells(read, fields, line);
      const tx = result.transactions[k]!;
      const day = String(tx.transactionDate).split(/[T ]/)[0]!; // a time after the day changes nothing
      const outside = journalDayWindowError(day); // any year: a row the import step would drop is not checked round
      if (outside) refuse(`Line ${line}: ${outside.slice(0, 80)}.`);
      const next = after === null ? '' : bare(fields[after]);
      const longer = header !== undefined && fields.length > header.length;
      if ((textAfter && fitsFigure(next, WITH_CENTS)) || (longer && fitsFigure(next, MONEYISH))) found.doubt = true;
      const cents = toCents(tx.amount)!;
      if (blank) return noAmount();
      const balance = balanceOf(fields, line);
      const kind = cents === 0 ? labelOf(description()) : undefined;
      if (kind && kind !== 'available' && balance !== null) return anchor(kind, balance);
      found.entries.push({ cents, balance, day, line, tx: k });
      return;
    }

    const error = errors.get(i);
    const unread = `Line ${line} could not be read${error ? ` (${error.slice(0, 60)})` : ''}.`;
    // Skipped by the parser without an error: no such line below the header may be one it could have imported.
    if (i > read.header && error === undefined && date !== null && !blank && fields.length >= read.minCells) {
      refuse(`Line ${line} looks like a transaction but would be left out.`);
    }
    const label = fields.findIndex((c) => labelOf(c) !== undefined);
    const dateLike = date === null && [fields[0]!, fields[read.dateColumn] ?? ''].some((c) => DATE_LIKE.test(c));
    const figure = figureColumns.some((c) => c !== null && fitsFigure(bare(fields[c]), MONEYISH));
    if (i < read.header) { // titles and summaries above the header
      const dated = date !== null || dateLike;
      // A dated line with a figure up here may be a transaction: only an opening line may stand there.
      if (dated && fields.some(isFigure)) {
        const kind = label === -1 ? undefined : labelOf(fields[label]!);
        if (kind !== 'opening') refuse(unread);
      }
      if (label !== -1) return named(fields, label, line);
      if (error !== undefined && fields.length >= read.minCells && figure) found.doubt = true;
      return;
    }
    if (date !== null) {
      if (!blank || oddQuote) refuse(unread);
      return noAmount();
    }
    if (dateLike) { // never a total or balance line
      if (figure || oddQuote) refuse(unread);
      return;
    }
    if (label !== -1) return named(fields, label, line);
    if (oddQuote) refuse(unread);
    if (figure && !isTotalLine(fields, read, column)) found.doubt = true;
  });
  return found;
}

type Verdict = Partial<Pick<BankCsvParseResult, 'transactions' | 'errors' | 'unchecked' | 'checkNote'>>;

export function checkStatementAmounts(result: BankCsvParseResult, csv = ''): Verdict {
  const read = result.csvRead;
  if (!read) return {};
  const column = balanceColumn(read);
  const { entries, opening, closing, accounts, noAmount, notes, doubt } = readLines(result, read, csv, column);
  const unexplained = unrestated(notes, entries, opening);
  if (unexplained) refuseNoAmount(unexplained.line); // before any answer that would import the file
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
  const columnsNamed = !read.positional || namesMatch(read);
  // A transaction without its own balance leaves the chain unable to hold the lines round it.
  if (entries.length === 0 || entries.some((e) => e.balance === null)) return unchecked;
  const steps = entries as Step[];

  // An opening line says which end is the oldest: above every transaction, or below every one.
  const first = opening.some((o) => o.at === 0);
  const last = opening.some((o) => o.at === steps.length);
  if (steps.length < 2 && !first && !last) return unchecked;
  const forward = walk(steps);
  const backward = walk([...steps].reverse());
  const ahead = forward.misfits.length === 0 && !last;
  const back = backward.misfits.length === 0 && !first;
  if (ahead && back && steps.length > 1) return unchecked; // the file does not show which end is the oldest
  if (ahead && datesOnlyFall(steps)) return unchecked; // the amounts say oldest first, every date says newest first
  const firstDay = steps[0]!.day;
  const lastDay = steps[steps.length - 1]!.day;
  // Banks post backdated lines, so file order stands whatever the dates say; reverse order needs dates that allow it.
  const fit = ahead ? forward : back && firstDay >= lastDay ? backward : null;
  if (!fit) {
    if (forward.misfits.length === 0 || backward.misfits.length === 0) return unchecked;
    const byDate = firstDay < lastDay ? [forward] : firstDay > lastDay ? [backward] : [forward, backward];
    if (byDate.some((w) => noVerdict(w.order))) return unchecked;
    if (accounts.size > 1) throw new StatementNotImportableError(TWO_ACCOUNTS);
    const { order, misfits } = byDate[0]!;
    const from = failingDay(order, 1); // a reordered day before it is not the line to name
    refuse(`The balances do not add up at line ${order[misfits.find((i) => i >= from) ?? misfits[0]!]!.line}.`);
  }
  // A balance printed left of the amount is never a clean check; nor is one that an opening or closing line denies.
  const leftOfAmount = column !== null && read.amountColumns.some((c) => c > column);
  const denied = opening.some((o) => o.balance !== fit!.opening) || closing.some((b) => b !== fit!.closing);
  if (!columnsNamed || result.balancesUnverifiable || doubt || leftOfAmount || denied || noAmount.size > 0) return unchecked;
  const oldest = fit!.order[0]!;
  if (opening.length > 0) return {};
  // Nothing printed stands before the oldest line, so its amount was compared with nothing: a person posts it.
  return {
    transactions: result.transactions.map((t, k) => (k === oldest.tx ? { ...t, noAutoPost: true } : t)),
    checkNote: oldestLineNote(oldest.line),
  };
}
