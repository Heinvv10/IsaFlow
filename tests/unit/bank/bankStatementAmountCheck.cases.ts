/**
 * Invented statements for bankStatementAmountCheck.test.ts: what each must do on its way through parseStatement.
 * `unchecked` imports, but nothing is posted from it.
 */
import type { BankFormat } from '@/modules/accounting/types/bank.types';

export type Outcome = 'imports' | 'unchecked' | 'refused' | 'mismatch';
export type Case = [expect: Outcome, name: string, csv: string, format: BankFormat];

export const j = (...lines: string[]) => lines.join('\n');
export const H = 'Date,Description,Debit,Credit,Balance';
export const G = 'Date,Description,Amount,Balance';
export const F = 'Date,Description,Amount,Balance,Reference';
export const S1 = '01/12/2026,A,100.00,,4900.00';
export const S2 = '02/12/2026,B,,250.00,5150.00';
export const S3 = '03/12/2026,C,50.00,,5100.00';
const std = 'standard_bank';

export const CORRECT_FILES: Case[] = [
  ['imports', 'oldest first', j(H, S1, S2, S3), std],
  ['imports', 'newest first', j(H, S3, S2, S1), std],
  ['unchecked', 'same day reordered', j(H, '01/12/2026,X,100.00,,4900.00', '01/12/2026,Z,50.00,,5100.00', '01/12/2026,Y,,250.00,5150.00'), std],
  ['unchecked', 'blank balance in the middle', j(H, S1, '02/12/2026,B,,250.00,', S3), std],
  ['unchecked', 'balance on the last row of each day only', j(H, '01/12/2026,A,100.00,,', '01/12/2026,A2,100.00,,4800.00', '02/12/2026,B,,250.00,', '02/12/2026,C,50.00,,5000.00'), std],
  ['unchecked', 'same balance on every row of a day', j(H, '01/12/2026,A,100.00,,4800.00', '01/12/2026,A2,100.00,,4800.00', '02/12/2026,B,,250.00,5050.00'), std],
  ['imports', 'overdraft', j(G, '2026-12-01,A,-100.00,-50.00', '2026-12-02,B,-25.00,-75.00', '2026-12-03,C,200.00,125.00'), 'generic'],
  ['unchecked', 'balance is the amount owed', j(G, '2026-12-01,A,-100.00,600.00', '2026-12-02,B,-25.00,625.00', '2026-12-03,C,200.00,425.00'), 'generic'],
  ['imports', 'title, dated footer, page lines, repeated header', j('Invented Bank', 'Statement date,31/12/2026', H, S1, 'Page 1 of 2', H, S2, S3, 'Generated on,22/12/2026,by,Internet Banking,Page 2 of 2'), std],
  ['refused', 'summary line and totals row above the header', j('Date,Total debits,Total credits', '31/12/2026,150.00,250.00', H, S1, S2, S3), std],
  ['refused', 'dated four-cell totals row above the header', j('Date,Opening,Total debits,Total credits,Closing', '31/12/2026,5000.00,150.00,250.00,5100.00', H, S1, S2, S3), std],
  ['imports', 'brought-forward row with no amount', j(H, '01/12/2026,Balance brought forward,,,5000.00', S1, S2), std],
  ['imports', 'total and closing balance footer', j(H, S1, S2, 'Total,,100.00,250.00,', 'Closing balance,,,,5150.00'), std],
  ['imports', 'account footer', j(G, '2026-12-01,A,-100.00,4900.00', '2026-12-02,B,-100.00,4800.00', 'End,of,export,account,20123456'), 'generic'],
  ['imports', 'footer with text in the amount column', j(G, '2026-12-01,A,-100.00,4900.00', '2026-12-02,B,-100.00,4800.00', 'Printed by,user,Page 2,of 2'), 'generic'],
  ['imports', 'extra named column', j(`${H},Branch`, `${S1},Sandton`, `${S2},Sandton`), std],
  ['imports', 'FNB with a title line', j('Invented Bank', F, '2026/12/01,A,-100.00,4900.00,R1', '2026/12/02,B,250.00,5150.00,R2'), 'fnb'],
  ['imports', 'Nedbank', j('Transaction Date,Value Date,Transaction Description,Debit Amount,Credit Amount,Balance', '2026-12-01,2026-12-01,A,100.00,,4900.00', '2026-12-02,2026-12-02,B,,250.00,5150.00'), 'nedbank'],
  ['imports', 'posting order differs from date order', j(H, '03/12/2026,A,100.00,,4900.00', '02/12/2026,B,,250.00,5150.00', '04/12/2026,C,50.00,,5100.00'), std],
  ['mismatch', 'export with rows filtered out', j(H, S1, '09/12/2026,D,10.00,,3000.00'), std],
  ['unchecked', 'one line', j(H, S1), std],
  ['unchecked', 'no balance column', j('Date,Description,Amount', '2026-12-01,A,-100.00', '2026-12-02,B,250.00'), 'generic'],
  ['imports', 'FNB, three months', j(F, '2026/10/01,a,-38.00,9962.00,1', '2026/11/02,b,-51.00,9911.00,2', '2026/12/03,c,403.00,10314.00,3'), 'fnb'],
  ['unchecked', 'FNB, one line', j(F, '2026/12/22,a,-115.00,885.00,r'), 'fnb'],
  ['imports', 'FNB, two lines', j(F, '2026/12/22,a,-150.00,9850.00,r1', '2026/12/22,b,2500.00,12350.00,r2'), 'fnb'],
];

/** One bad row alone, then as the oldest, a middle and the newest of three rows whose balances are true. */
function placed(name: string, bad: (day: number, balance: string) => string, delta: number, expects: Outcome[]): Case[] {
  const alone: Case = [expects[0]!, `${name}: alone`, j(H, bad(1, '5000.00')), std];
  return [alone, ...[1, 2, 3].map((at): Case => {
    let balance = 20000;
    const rows = [1, 2, 3].map((d) => {
      balance += d === at ? delta : -10;
      return d === at ? bad(d, balance.toFixed(2)) : `0${d}/12/2026,ok,10.00,,${balance.toFixed(2)}`;
    });
    return [expects[at]!, `${name}: ${['oldest', 'middle', 'newest'][at - 1]}`, j(H, ...rows), std];
  })];
}
const r = 'refused', m = 'mismatch', n = 'unchecked';

export const MALFORMED_FILES: Case[] = [
  ...placed('debit with an unquoted thousands comma', (d, b) => `0${d}/12/2026,x,1,234.50,,${b}`, -1234.5, [r, r, r, r]),
  ...placed('credit with an unquoted thousands comma', (d, b) => `0${d}/12/2026,x,,1,234.50,${b}`, 1234.5, [r, r, r, r]),
  ['unchecked', 'round unquoted debit, balance blank: middle', j(H, '01/12/2026,ok,10.00,,19990.00', '02/12/2026,x,1,000.00,', '03/12/2026,ok,10.00,,18980.00'), std],
  ...placed('round unquoted debit, balance present', (d, b) => `0${d}/12/2026,x,1,000.00,,${b}`, -1000, [r, r, r, r]),
  ...[1, 2, 3].map((at): Case => {
    let balance = 20000;
    const rows = [1, 2, 3].map((d) => {
      balance += d === at ? 1234.5 : -10;
      return d === at ? `0${d}/12/2026,x,,1,234.50,` : `0${d}/12/2026,ok,10.00,,${balance.toFixed(2)}`;
    });
    return [m, `unquoted credit, balance blank: ${['oldest', 'middle', 'newest'][at - 1]}`, j(H, ...rows), std];
  }),
  ...placed('comma in the description, balance blank', (d) => `0${d}/12/2026,Smith, J,100.00,,`, -100, [r, r, r, r]),
  ...placed('comma in the description, balance present', (d, b) => `0${d}/12/2026,Smith, J,100.00,,${b}`, -100, [r, r, r, r]),
  [r, 'columns in another order', j('Date,Reference,Description,Debit,Credit,Balance', '01/12/2026,R1,x,100.00,,4900.00', '02/12/2026,7,y,,100.00,5000.00'), std],
  [r, 'Credit before Debit', j('Date,Description,Credit,Debit,Balance', '01/12/2026,a,,100.00,4900.00', '02/12/2026,b,,50.00,4850.00'), std],
  [r, 'debit and credit both filled', j(H, '01/12/2026,x,-100.00,50.00,5000.00'), std],
  [r, 'header without a balance column', j('Date,Description,Debit,Credit', '01/12/2026,x,,1,234.50'), std],
  [r, 'no header line', j('01/12/2026,A,1.00,,9.00', '02/12/2026,x,1,234.50,,5000.00'), std],
  [r, 'balance left of the amount', j('Date,Description,Balance,Amount', '2026-12-01,x,20000.00,-1,234.50', '2026-12-02,y,19990.00,-10.00', '2026-12-03,z,19980.00,-10.00'), 'generic'],
];

/** Rows placed as the oldest or the newest of three, or alone: here the balances give no verdict. */
export const SHAPE_FILES: Case[] = [
  [n, 'debit and zero credit, balance empty: alone', j(H, '01/12/2026,x,1,000.00,'), std],
  [n, 'debit and zero credit, balance empty: first of three', j(H, '01/12/2026,x,1,000.00,', '02/12/2026,ok,10.00,,18990.00', '03/12/2026,ok,10.00,,18980.00'), std],
  [n, 'debit and zero credit, balance empty: last of three', j(H, '01/12/2026,ok,10.00,,19990.00', '02/12/2026,ok,10.00,,19980.00', '03/12/2026,x,1,000.00,'), std],
  [n, 'credit and balance filled, an empty sixth cell', j(H, '01/12/2026,x,,1,234.50,'), std],
  [n, 'one generic line, amount and balance filled', j(G, '2026-12-01,Rent,-1,234.50'), 'generic'],
  [n, 'one FNB line, no reference', j(F, '2026/12/01,Rent,-1,234.50,5000.00'), 'fnb'],
  [n, 'one generic line, a number in two cells', j(G, '2026-12-01,Unit, 4,-100.00'), 'generic'],
  [n, 'one line with an extra named column', j(`${H},Branch`, '01/12/2026,x,1,000.00,,5000.00'), std],
];

export const OTHER_LAYOUT_FILES: Case[] = [
  [r, 'footer after a bad row, header in another language', j('Datum,Omskrywing,Debiet,Krediet,Saldo', '01/12/2026,Rent,1,234.50,,5000.00', 'Date,Total debits,Total credits', 'Closing balance,31/12/2026,,,,5000.00'), std],
  [r, 'two header-like lines', j('Date,Amount,In,Out,Balance', G, '2026-12-01,Rent,-1,234.50,5000.00'), 'generic'],
  [n, 'double-spaced header', j('Statement period,01/12/2026,31/12/2026', 'Transaction  Date,Description,Amount,Balance', '2026-12-01,Rent,-100.00,5000.00'), 'generic'],
  [r, 'currency symbol in the debit cell', j(H, '01/12/2026,Rent,R100.00,25.00,5000.00'), std],
  [r, 'description over two lines', j(G, '2026-12-01,Fee,-5.00,5000.00', '2026-12-02,"Supplier', 'payment",-100.00,4900.00'), 'generic'],
  [r, 'negative debit', j(H, '01/12/2026,Reversal,-100.00,0.00,5000.00'), std],
  [r, 'trailing minus', j(G, '2026-12-01,Rent,100.00-,5000.00'), 'generic'],
  [r, 'comma decimals with dot thousands', j(G, '2026-12-02,Rent,"-1.234,50",5000.00'), 'generic'],
  [n, 'footer with an account number', j(G, '2026-12-01,Rent,-100.00,5000.00', 'End,of,export,account,20123456'), 'generic'],
  [r, 'blank lines on top', j('', '', H, '01/12/2026,Rent,1,234.50,,5000.00'), std],
];
