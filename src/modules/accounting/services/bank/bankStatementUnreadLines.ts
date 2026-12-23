/** Which of a parser's errors a person should hear of. Pure. */
import type { CsvRead } from '../../types/bankParse.types';
import { labelOf, SHORT_FORWARD } from './bankStatementAmountCheck';

const namesBalance = (cell: string) => SHORT_FORWARD.test(cell) || labelOf(cell) === 'opening' || labelOf(cell) === 'closing';

/**
 * The errors without those on a line the amount check takes as an opening or closing balance line: a parser finds no
 * transaction on one because there is none. For what is reported only: what is stored is decided on every error.
 */
export const unreadLineErrors = <E extends { row: number }>(errors: E[], read?: CsvRead): E[] =>
  errors.filter((error) => !read?.lines[error.row - 1]?.some(namesBalance));
