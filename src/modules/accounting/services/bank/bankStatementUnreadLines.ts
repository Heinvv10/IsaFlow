/** Which of a parser's errors a person should hear of. Pure. */
import type { CsvRead } from '../../types/bankParse.types';
import { normalizeDateFlexible } from '../../utils/bankCsvParserUtils';
import { balanceColumn, bare, labelOf, SHORT_FORWARD } from './bankStatementAmountCheck';

const namesBalance = (text: string) => SHORT_FORWARD.test(text) || labelOf(text) === 'opening' || labelOf(text) === 'closing';

const ZERO = /^[+-]?0(?:[.,]0{1,2})?$/;
const TIME_OF_DAY = /[ T](?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
const NUMERIC_DATE = /^(?:\d{4}[/-]\d\d?[/-]\d\d?|\d\d?[/-]\d\d?[/-]\d{4}|\d{8})$/;
const MONTH = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const MONTH_DATE = new RegExp(`^(?:0?[1-9]|[12]\\d|3[01])[ -](?:${MONTH})[ -](?:\\d\\d){1,2}$`, 'i');
const ACCOUNT_HEADER = /^account(?: number| no\.?)?$/i;
const ACCOUNT_NUMBER = /^\d(?:[ -]*\d){5,}$/; // digits, at least six of them

/** The whole cell is a date, with or without a time of day: nothing else stands in it. */
function isWholeDate(cell: string): boolean {
  const day = cell.replace(TIME_OF_DAY, '');
  return MONTH_DATE.test(day) || (NUMERIC_DATE.test(day) && normalizeDateFlexible(day) !== null);
}

/** A digit that may be money: not in a whole date, and not zero. */
const isFigure = (cell: string) => /\d/.test(cell) && !isWholeDate(cell) && !ZERO.test(bare(cell));

/**
 * Per column headed as an account number, the number every transaction line holds there; '' for any other column, or
 * where the lines differ. The parsers name no account column.
 */
function accountCells({ lines, txLines, header }: CsvRead): string[] {
  const first = lines[txLines[0] ?? -1] ?? [];
  return (lines[header] ?? []).map((name, c) => {
    const number = first[c] ?? '';
    const shared = ACCOUNT_HEADER.test(name) && ACCOUNT_NUMBER.test(number) && txLines.every((i) => lines[i]![c] === number);
    return shared ? number : '';
  });
}

/** What a file's lines are judged by, worked out once for the file. */
const columnsOf = (read: CsvRead) => ({
  balance: balanceColumn(read), accounts: accountCells(read), descriptions: new Set(read.descriptionColumns),
});

/**
 * A balance line, told strictly: the description is exactly a balance label, or is empty and the label is the only
 * filled cell besides the date and the balance; the amount is empty or zero; and no figure (isFigure) stands outside
 * the balance, the account number aside. Anything else may be a transaction, so in doubt the answer is no.
 */
function isBalanceLine(fields: string[], read: CsvRead, { balance, accounts, descriptions }: ReturnType<typeof columnsOf>): boolean {
  if (read.amountColumns.some((c) => bare(fields[c]) !== '' && !ZERO.test(bare(fields[c])))) return false;
  if (fields.some((f, c) => c !== balance && f !== accounts[c] && isFigure(f))) return false;
  const described = fields.filter((f, c) => descriptions.has(c) && f !== '').join(' ');
  if (described !== '') return namesBalance(described);
  const filled = fields.filter((f, c) => c !== balance && !(c === read.dateColumn && isWholeDate(f)) && bare(f) !== '');
  return filled.length === 1 && namesBalance(filled[0]!);
}

/**
 * The errors without those on a balance line: a parser finds no transaction on one because there is none. For what is
 * reported only: what is stored is decided on every error.
 */
export function unreadLineErrors<E extends { row: number }>(errors: E[], read?: CsvRead): E[] {
  if (!read) return errors;
  const columns = columnsOf(read);
  return errors.filter((error) => !isBalanceLine(read.lines[error.row - 1] ?? [], read, columns));
}
