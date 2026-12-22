/** Invented correct statements, and the same statements with one line changed, for the damage test. Seeded. */
import type { BankFormat } from '@/modules/accounting/types/bank.types';

export type Layout = 'standard_bank' | 'generic' | 'fnb';
/** `day` is the day the line was posted; `shown` the date printed on it when that is another one. */
export interface Row { day: number; cents: number; balance: number; blank?: boolean; shown?: number }
export interface Statement { layout: Layout; rows: Row[]; opening: number; newestFirst: boolean; anchored: boolean }

const HEADERS: Record<Layout, string> = {
  standard_bank: 'Date,Description,Debit,Credit,Balance', generic: 'Date,Description,Amount,Balance', fnb: 'Date,Description,Amount,Balance,Reference',
};
const money = (cents: number) => (cents / 100).toFixed(2);
const two = (n: number) => String(n).padStart(2, '0');

export function random(seed: number): (below: number) => number {
  let s = seed;
  return (below) => { s = (s * 48271) % 2147483647; return s % below; };
}

export type Kind = 'any' | 'recurring' | 'closes where it opened' | 'blank balances' | 'card dates';

export function statement(rand: (n: number) => number, kind: Kind, anchored: boolean): Statement {
  const opening = 100000 + rand(100000);
  let balance = opening;
  let day = kind === 'card dates' ? 4 : 1;
  const size = 4 + rand(6);
  const rows: Row[] = [];
  for (let i = 0; i < size; i++) {
    day += rand(2) * (1 + rand(2));
    const magnitude = kind === 'recurring' ? [1000, 1000, 2000, 5000][rand(4)]! : 100 + rand(50000);
    let cents = rand(2) ? magnitude : -magnitude;
    if (kind === 'closes where it opened' && i === size - 1) cents = opening - balance || 100;
    balance += cents;
    const blank = kind === 'blank balances' && i > 0 && i < size - 1 && rand(2) === 1;
    // A card purchase carries the day of the purchase, one to three days before it is posted.
    rows.push({ day, cents, balance, blank, shown: kind === 'card dates' ? day - 1 - rand(3) : undefined });
  }
  return { layout: (['standard_bank', 'generic', 'fnb'] as const)[rand(3)]!, rows, opening, newestFirst: rand(2) === 1, anchored };
}

export function line(layout: Layout, { day: posted, shown, cents, balance, blank }: Row): string {
  const day = shown ?? posted;
  const printed = blank ? '' : money(balance);
  if (layout === 'standard_bank') {
    return `${two(day)}/12/2026,Item,${cents < 0 ? money(-cents) : ''},${cents > 0 ? money(cents) : ''},${printed}`;
  }
  const date = layout === 'fnb' ? `2026/12/${two(day)}` : `2026-12-${two(day)}`;
  return `${date},Item,${money(cents)},${printed}${layout === 'fnb' ? ',r' : ''}`;
}

/** The file: `lines` oldest first, between the opening and closing lines when the statement has them. */
export function file(s: Statement, lines = s.rows.map((r) => line(s.layout, r))): { csv: string; format: BankFormat } {
  const named = (name: string, cents: number) => `${name},,${s.layout === 'standard_bank' ? ',' : ''},${money(cents)}${s.layout === 'fnb' ? ',' : ''}`;
  const last = s.rows[s.rows.length - 1]!.balance;
  const body = s.anchored ? [named('Opening balance', s.opening), ...lines, named('Closing balance', last)] : [...lines];
  return { csv: [HEADERS[s.layout], ...(s.newestFirst ? body.reverse() : body)].join('\n'), format: s.layout };
}

/** Lines a footer or a page break could leave where a transaction was. */
export const LOOKS_IGNORABLE = (layout: Layout): string[] => [
  'Page 1 of 2', HEADERS[layout], 'Notes,see,overleaf', 'Total,,,', 'Available balance,,,5.00', 'End of page,Item,continued,,', ',,,',
];

type Damage = (s: Statement, at: number, rand: (n: number) => number) => string[];
const lines = (s: Statement) => s.rows.map((r) => line(s.layout, r));
const replaced = (s: Statement, at: number, ...by: string[]) => [...lines(s).slice(0, at), ...by, ...lines(s).slice(at + 1)];
const withCents = (s: Statement, at: number, cents: number) => replaced(s, at, line(s.layout, { ...s.rows[at]!, cents }));

export const DAMAGE: Record<string, Damage> = {
  'another amount': (s, at, rand) => withCents(s, at, s.rows[at]!.cents + (rand(2) ? 1 : -1) * [100, 400, 1000, 3000][rand(4)]!),
  'the other sign': (s, at) => withCents(s, at, -s.rows[at]!.cents),
  'a line gone': (s, at) => replaced(s, at),
  'a line twice': (s, at) => replaced(s, at, lines(s)[at]!, lines(s)[at]!),
  'a line that looks ignorable': (s, at, rand) => replaced(s, at, LOOKS_IGNORABLE(s.layout)[rand(7)]!),
};
