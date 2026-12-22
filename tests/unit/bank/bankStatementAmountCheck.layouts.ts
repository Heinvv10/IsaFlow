/** Invented statements, one layout question each: what the amount check answers, and the amounts it keeps. */
import type { BankFormat } from '@/modules/accounting/types/bank.types';
import { F, G, H, S1, S2, S3, j, type Outcome } from './bankStatementAmountCheck.cases';

export type Layout = [expect: Outcome, name: string, csv: string, format: BankFormat, amounts?: number[]];

const N = 'Transaction Date,Value Date,Transaction Description,Debit Amount,Credit Amount,Balance';
const N1 = '2026-12-01,2026-12-01,A,100.00,,4900.00';
const N2 = '2026-12-02,2026-12-02,B,,250.00,5150.00';
const day = (d: number, amount: string, balance: string) => `2026-12-0${d},x,${amount},${balance}`;
const backToStart = (...rows: string[]) => j(G, ...rows);
const two = [-100, 250];
const three = [-100, 250, -50];

export const LAYOUTS: Layout[] = [
  // A statement that closes where it opened.
  ['imports', 'closes where it opened', backToStart(day(1, '100', '100'), day(2, '-60', '40'), day(3, '-40', '0')), 'generic', [100, -60, -40]],
  ['mismatch', 'closes where it opened, one amount off', backToStart(day(1, '100', '100'), day(2, '-6.00', '40'), day(3, '-40', '0')), 'generic'],
  ['mismatch', 'closes where it opened, one sign off', backToStart(day(1, '100', '100'), day(2, '60', '40'), day(3, '-40', '0')), 'generic'],
  ['unchecked', 'closes where it opened, a day gone', backToStart(day(1, '100', '100'), day(3, '-40', '0')), 'generic'],
  ['mismatch', 'closes where it opened, a day twice', backToStart(day(1, '100', '100'), day(2, '-60', '40'), day(2, '-60', '40'), day(3, '-40', '0')), 'generic'],
  // Total, opening, closing and available-balance lines, repeated headers and page lines.
  ['imports', 'a total line named in the first cell', j(H, S1, S2, 'Total debits,,100.00,,'), 'standard_bank', two],
  ['imports', 'a total line named in the second cell', j(H, S1, S2, ',Total,100.00,250.00,'), 'standard_bank', two],
  ['imports', 'a total line in the Nedbank layout', j(N, N1, N2, 'Total Transactions,,,100.00,250.00,'), 'nedbank', two],
  ['imports', 'an available balance line without a date', j(H, S1, S2, 'Available balance,,,,9000.00'), 'standard_bank', two],
  ['imports', 'an available balance line with a date', j(H, S1, S2, '02/12/2026,Available balance,,,9000.00'), 'standard_bank', two],
  ['imports', 'a header repeated before the first line', j(H, H, S1, S2), 'standard_bank', two],
  ['unchecked', 'a closing balance line that differs', j(H, S1, S2, 'Closing balance,,,,9000.00'), 'standard_bank', two],
  ['unchecked', 'an opening balance line that differs', j(H, 'Opening balance,,,,9000.00', S1, S2), 'standard_bank', two],
  // Empty cells and ways of writing a number.
  ['imports', 'a dash for every empty cell', j(H, '01/12/2026,A,100.00,-,4900.00', '02/12/2026,B,-,250.00,-', S3), 'standard_bank', three],
  ['imports', 'a space after the minus sign', j(G, '2026-12-01,A,- 100.00,4900.00', '2026-12-02,B,250.00,5150.00'), 'generic', two],
  ['imports', 'extra decimals that are all zeros', j(G, '2026-12-01,A,-100.0000,4900.0000', '2026-12-02,B,250.000,5150.000'), 'generic', two],
  ['refused', 'an amount with three decimals', j(G, '2026-12-01,A,-100.005,4900.00', '2026-12-02,B,250.00,5150.00'), 'generic'],
  ['refused', 'a balance with three decimals', j(G, '2026-12-01,A,-100.00,4900.005', '2026-12-02,B,250.00,5150.00'), 'generic'],
  ['refused', 'a negative credit', j(H, '01/12/2026,A,,-100.00,4900.00', S2), 'standard_bank'],
  // A dated line with no amount.
  ['unchecked', 'a dated line with no amount and no balance, Nedbank', j(N, N1, '2026-12-02,2026-12-02,Note,,,', N2), 'nedbank', two],
  ['unchecked', 'a dated line with no amount and no balance, Standard Bank', j(H, S1, '02/12/2026,Note,,,', S2), 'standard_bank', two],
  ['unchecked', 'a dated line with no amount and no balance, FNB', j(F, '2026/12/01,A,-100.00,4900.00,r', '2026/12/02,Note,,,', '2026/12/02,B,250.00,5150.00,r'), 'fnb', two],
  ['mismatch', 'a dated line with no amount where the balances break', j(N, N1, '2026-12-02,2026-12-02,Note,,,', '2026-12-03,2026-12-03,B,20.00,,5080.00'), 'nedbank'],
  // Lines at 0.00 that do not follow.
  ['unchecked', 'a line at 0.00 balance at the newest end', j(H, S1, S2, '03/12/2026,Pending,50.00,,0.00'), 'standard_bank', three],
  ['unchecked', 'a line at 0.00 balance at the newest end, newest first', j(H, '03/12/2026,Pending,50.00,,0.00', S2, S1), 'standard_bank', [-50, 250, -100]],
  ['mismatch', 'a line at 0.00 balance inside the file', j(H, S1, '02/12/2026,Pending,10.00,,0.00', S2), 'standard_bank'],
  // The order of the lines.
  ['unchecked', 'dates that run against the balances', j(G, '2026-12-01,A,-10,110', '2026-12-02,B,-10,120'), 'generic'],
  ['mismatch', 'an opening balance that fits only at the far end', j(H, '30/11/2026,Balance brought forward,,,1000.00', '01/12/2026,A,100.00,,900.00', '02/12/2026,B,50.00,,1000.00'), 'standard_bank'],
  ['unchecked', 'one closing balance a day, opening line on the first', j(G, '2026-12-01,Balance brought forward,,100', '2026-12-01,A,10,130', '2026-12-01,B,20,130', '2026-12-02,C,40,170'), 'generic', [10, 20, 40]],
  ['unchecked', 'a reordered day with one balance blank', j(G, '2026-12-01,A,-10,990', '2026-12-02,C,-30,940', '2026-12-02,B,-20,', '2026-12-02,E,5,945', '2026-12-03,D,-10,935'), 'generic', [-10, -30, -20, 5, -10]],
  ['unchecked', 'every line on one day and no order that joins', j(G, '2026-12-01,A,100,1100', '2026-12-01,B,-100,999'), 'generic'],
  ['unchecked', 'the close of a reordered day is on a line with no balance', j(G, '2026-12-01,A,-10,990', '2026-12-02,C,-30,', '2026-12-02,B,-20,970', '2026-12-03,D,-10,930'), 'generic', [-10, -30, -20, -10]],
  ['unchecked', 'the close of a reordered first day is on a line with no balance', j(G, '2026-12-01,C,-30,', '2026-12-01,B,-20,970', '2026-12-02,D,-10,930'), 'generic', [-30, -20, -10]],
  ['unchecked', 'a balance left of the amount', j('Date,Description,Balance,Amount', '2026-12-01,A,4900,-100', '2026-12-02,B,5150,250'), 'generic', two],
  ['imports', 'a space after the minus sign of a balance', j(G, '2026-12-01,A,-100,- 50.00', '2026-12-02,B,-25,- 75.00'), 'generic', [-100, -25]],
  // Lines that are not transactions.
  ['refused', 'two amounts written with unquoted commas', j(H, '30/11/2026,Opening balance,,,0', '01/12/2026,Rent,1,000.00,,-1000.00', '02/12/2026,Salary,,1,000.00,0.00'), 'standard_bank'],
  ['refused', 'a payment whose description runs over two lines', j('Description,Date,Amount,Balance', 'A,2026-12-01,100.00,1100.00', 'B,2026-12-02,-50.00,1050.00', '"Supplier', 'payment",2026-12-03,-100.00,950.00'), 'generic'],
  ['refused', 'a five-digit year', j('"Date","Description","Amount","Balance","Reference"', '2026/12/01,A,-10,990,A', '10000/01/01,B,-100,890,B', '2026/12/03,C,-10,880,C'), 'fnb'],
  // Which column is a balance.
  ['unchecked', 'numeric references where the layout has its balance', j('"Date","Description","Amount","Reference"', '2026/12/01,A,-10,10001', '2026/12/02,B,-10,10002'), 'fnb', [-10, -10]],
  ['unchecked', 'numeric references that step like a balance', j('"Date","Description","Amount","Reference"', '2026/12/01,A,-10,10001', '2026/12/02,B,-10,9991'), 'fnb', [-10, -10]],
  ['imports', 'a balance column named Saldo', j('Date,Description,Debit,Credit,Saldo', S1, S2), 'standard_bank', two],
  ['imports', 'a balance column named Account Balance, generic', j('Date,Description,Amount,Account Balance', '2026-12-01,A,-100,4900', '2026-12-02,B,250,5150'), 'generic', two],
  ['mismatch', 'a balance column named Account Balance that does not join', j('Date,Description,Amount,Account Balance', '2026-12-01,A,-100,4900', '2026-12-02,B,250,9000'), 'generic'],
  ['imports', 'Balance beside Available balance, generic', j('Date,Description,Amount,Available balance,Balance', '2026-12-01,A,-100,7,4900', '2026-12-02,B,250,7,5150'), 'generic', two],
  ['unchecked', 'Available balance where the layout has its balance, Balance elsewhere', j('Date,Description,Debit,Credit,Available balance,Balance', '01/12/2026,A,100.00,,7,4900.00', '02/12/2026,B,,250.00,7,5150.00'), 'standard_bank', two],
];
