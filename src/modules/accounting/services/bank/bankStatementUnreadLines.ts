/** Which of a parser's errors a person should hear of. Pure. */
import { isRealCalendarDate } from '@/lib/validation';
import type { CsvRead } from '../../types/bankParse.types';
import { balanceColumn, bare, fitsFigure, isTotalLine, labelOf, PLAIN, SHORT_FORWARD } from './bankStatementAmountCheck';
import { TOTAL_NOTE } from './bankStatementUnchecked';

const namesBalance = (text: string) => SHORT_FORWARD.test(text) || labelOf(text) === 'opening' || labelOf(text) === 'closing';

const ZERO = /^[+-]?0(?:[.,]0{1,2})?$/;
const TIME = /[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/; // 24-hour, behind a date
const MONTHS = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
/** The only date forms that keep a line quiet. */
const DATE_FORMS = [
  /^(?<year>\d{4})([-/])(?<month>\d\d)\2(?<day>\d\d)$/,
  /^(?<day>\d\d)([-/])(?<month>\d\d)\2(?<year>\d{4})$/,
  /^(?<year>\d{4})(?<month>\d\d)(?<day>\d\d)$/,
  new RegExp(`^(?<day>\\d\\d?) (?<month>${MONTHS}) (?<year>\\d{4})$`, 'i'),
];
const ACCOUNT_HEADER = /^account(?: number| no\.?)?$/i;

/** The whole cell is one real date from 1990 to 2100 in one of those forms. */
function isWholeDate(cell: string): boolean {
  const date = cell.replace(TIME, '');
  const parts = DATE_FORMS.map((form) => form.exec(date)).find(Boolean)?.groups;
  if (!parts) return false;
  const { year, month, day } = parts as { year: string; month: string; day: string };
  const number = /\d/.test(month) ? month : String('janfebmaraprmayjunjulaugsepoctnovdec'.indexOf(month.slice(0, 3).toLowerCase()) / 3 + 1);
  return +year >= 1990 && +year <= 2100 && isRealCalendarDate(`${year}-${number.padStart(2, '0')}-${day.padStart(2, '0')}`);
}

/** Outside the balance column: no digit in any script, a zero, or a whole date. */
const isHarmless = (cell: string) => !/\p{N}/u.test(cell) || ZERO.test(bare(cell)) || isWholeDate(cell);
/** In the balance column: one figure, or nothing. */
const isBalance = (cell: string) => bare(cell) === '' || fitsFigure(bare(cell), PLAIN);

/** Six digits or more, or masked: six characters or more with at least four digits. Spaces and hyphens allowed. */
const isAccountNumber = (cell: string) => /^[\d*xX•][\d*xX• -]{5,}$/.test(cell)
  && cell.replace(/\D/g, '').length >= (/[*xX•]/.test(cell) ? 4 : 6);

/**
 * Per column headed as an account number, the number every transaction line holds there; '' for any other column, or
 * where the lines differ. The parsers name no account column.
 */
function accountCells({ lines, txLines, header }: CsvRead): string[] {
  const first = lines[txLines[0] ?? -1] ?? [];
  return (lines[header] ?? []).map((name, c) => {
    const number = first[c] ?? '';
    const shared = ACCOUNT_HEADER.test(name) && isAccountNumber(number) && txLines.every((i) => lines[i]![c] === number);
    return shared ? number : '';
  });
}

/** What a file's lines are judged by, worked out once for the file. */
const columnsOf = (read: CsvRead) => ({
  balance: balanceColumn(read), accounts: accountCells(read), descriptions: new Set(read.descriptionColumns),
});

/**
 * A balance line, told strictly: every cell is harmless, the account number, or one figure in the balance column; the
 * amount is empty or zero; and the description is exactly a balance label, or is empty and the label is the only filled
 * cell besides the date and the balance. Anything else may be a transaction, so in doubt the answer is no.
 */
function isBalanceLine(fields: string[], read: CsvRead, { balance, accounts, descriptions }: ReturnType<typeof columnsOf>): boolean {
  if (read.amountColumns.some((c) => bare(fields[c]) !== '' && !ZERO.test(bare(fields[c])))) return false;
  if (!fields.every((f, c) => (c === balance ? isBalance(f) : isHarmless(f) || f === accounts[c]))) return false;
  const described = fields.filter((f, c) => descriptions.has(c) && f !== '').join(' ');
  if (described !== '') return namesBalance(described);
  const filled = fields.filter((f, c) => c !== balance && !(c === read.dateColumn && isWholeDate(f)) && bare(f) !== '');
  return filled.length === 1 && namesBalance(filled[0]!);
}

/** A line under the header that the amount check takes as a total line. */
const isTotalRow = (row: number, read: CsvRead, balance: number | null) =>
  row - 1 > read.header && isTotalLine(read.lines[row - 1] ?? [], read, balance);

/**
 * The errors of the lines that could not be read: without those on a balance line, where a parser finds no transaction
 * because there is none, and on a total line (totalLineNotes). For what is reported only: what is stored is decided on
 * every error.
 */
export function unreadLineErrors<E extends { row: number }>(errors: E[], read?: CsvRead): E[] {
  if (!read) return errors;
  const columns = columnsOf(read);
  return errors.filter((e) => !isTotalRow(e.row, read, columns.balance) && !isBalanceLine(read.lines[e.row - 1] ?? [], read, columns));
}

/** What to say instead of the parser's error on a total line. Its figure is compared with nothing. */
export function totalLineNotes(errors: Array<{ row: number }>, read?: CsvRead): string[] {
  if (!read) return [];
  const balance = balanceColumn(read);
  return errors.some((e) => isTotalRow(e.row, read, balance)) ? [TOTAL_NOTE] : [];
}
