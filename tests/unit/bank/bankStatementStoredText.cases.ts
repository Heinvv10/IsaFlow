/** Every invented statement of the amount check tests, and some whose extra columns or cells decide what is stored. */
import { readFileSync } from 'node:fs';
import type { BankFormat } from '@/modules/accounting/types/bank.types';
import * as cases from './bankStatementAmountCheck.cases';
import { LAYOUTS } from './bankStatementAmountCheck.layouts';

const { F, G, H, j } = cases;
const D = 'Date,Description,Amount';
const quotedF = '"Date","Description","Amount"';

const EXTRA: Array<[name: string, csv: string, format?: BankFormat]> = [
  ['extra cell after the description', j('Date,Amount,Description', '2026-12-01,-10.00,PAYMENT,JOHN'), 'generic'],
  ['unquoted comma, running balance', j(`${G.replace('Balance', 'Balance,Category')}`, '2026-12-01,PAYMENT,-10.00,990.00,Food, drink'), 'generic'],
  ['unquoted comma, Branch last', j(`${H},Branch`, '01/12/2026,PAYMENT,10.00,,990.00,Sandton, GP'), 'standard_bank'],
  ['FNB, a Details column', j(`${quotedF},"Balance","Reference","Details"`, '2026/12/01,RPFEE B,-10.00,990.00,r1,yy', '2026/12/02,RPFEE B,-10.00,980.00,r2,zz')],
  ['FNB, reference and balance swapped', j(`${D},Reference,Balance`, '2026/12/01,A,-10.00,r1,990.00', '2026/12/02,B,-10.00,r2,980.00'), 'fnb'],
  ['FNB, a reference and no balance', j(`${D},Reference`, '2026/12/01,A,-10.00,10001', '2026/12/02,B,-10.00,10002'), 'fnb'],
  ['FNB, Account Balance', j(`${quotedF},"Account Balance","Reference"`, '2026/12/01,A,100.00,1100.00,r', '2026/12/02,B,-200.00,900.00,s')],
  ['FNB, no header line', j('2026/12/01,A,-10.00,990.00,r', '2026/12/01,A,-10.00,990.00,r', '2026/12/02,B,-10.00,980.00,s'), 'fnb'],
  ['FNB, two description columns', j(`${F},Description 2`, '2026/12/01,A,-10.00,990.00,r,more', '2026/12/02,B,-10.00,980.00,s,more'), 'fnb'],
  ...['Transaction Description', 'Narration', 'Transaction Type'].map((second): [string, string] => [`FNB, ${second} and Details`,
    j(`"Date","${second}","Amount","Balance","Reference","Details"`, '2026/12/01,A,-10.00,990.00,r1,card', '2026/12/02,B,-10.00,980.00,r2,card')]),
  ['interest rate line', j(H, '01/12/2026,A,10.00,,990.00', '02/12/2026,DEBIT INTEREST RATE 10.5%,0.00,,990.00', '03/12/2026,B,20.00,,970.00'), 'standard_bank'],
  ['opening label at 0.00', j(G, '2026-12-01,Opening bal,0.00,100', '2026-12-01,A,-10,90'), 'generic'],
];

const corpus = JSON.parse(readFileSync('tests/fixtures/bank/amount-check-corpus.json', 'utf8')) as Array<{ name: string; csv: string }>;

export const FILES: Array<{ key: string; csv: string; format?: BankFormat }> = [
  ...Object.entries(cases).flatMap(([set, list]) => (set.endsWith('_FILES')
    ? (list as cases.Case[]).map(([, name, csv, format]) => ({ key: `${set}: ${name}`, csv, format })) : [])),
  ...LAYOUTS.map(([, name, csv, format]) => ({ key: `LAYOUTS: ${name}`, csv, format })),
  ...corpus.map(({ name, csv }) => ({ key: `REPOSITORY: ${name}`, csv })),
  ...EXTRA.map(([name, csv, format]) => ({ key: `STORED: ${name}`, csv, format })),
];
