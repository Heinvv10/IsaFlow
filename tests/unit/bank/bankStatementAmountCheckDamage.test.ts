/**
 * The amount check against invented statements with one line changed. A changed line inside a file must never leave it
 * checked. The first and last lines have a neighbour on one side only; opening and closing lines hold them.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { parseStatement } from '@/modules/accounting/services/bank/bankStatementParseService';
import { DAMAGE, file, random, statement } from './bankStatementAmountCheck.damage';

const KINDS = ['any', 'recurring', 'closes where it opened', 'blank balances', 'card dates'] as const;
const ROUNDS = 150; // per damage, shape of amounts, and place

async function checked({ csv, format }: ReturnType<typeof file>): Promise<boolean> {
  try {
    return !(await parseStatement({ fileType: 'csv', csvContent: csv, bankFormat: format })).unchecked;
  } catch (err) {
    if ((err as Error).name !== 'StatementNotImportableError') throw err;
    return false;
  }
}

async function stillChecked(name: string, place: 'first' | 'inside' | 'last', anchored: boolean): Promise<number> {
  let count = 0;
  for (const kind of KINDS) {
    const rand = random(7);
    for (let n = 0; n < ROUNDS; n++) {
      const s = statement(rand, kind, anchored);
      const at = place === 'first' ? 0 : place === 'last' ? s.rows.length - 1 : 1 + rand(s.rows.length - 2);
      if (await checked(file(s, DAMAGE[name]!(s, at, rand)))) count++;
    }
  }
  return count;
}

describe('the statements before any change', () => {
  it.each([false, true])('are all checked (opening and closing lines: %s)', async (anchored) => {
    for (const kind of KINDS) {
      const rand = random(7);
      for (let n = 0; n < ROUNDS; n++) {
        const s = statement(rand, kind, anchored);
        const made = file(s);
        // A line without its own balance leaves the file unchecked; so does a newest-first file whose dates rise, and
        // an oldest-first one whose dates only fall.
        const days = s.rows.map((r) => r.shown ?? r.day);
        const against = days[days.length - 1]! < days[0]!
          && (s.newestFirst || days.every((d, i) => i === 0 || d <= days[i - 1]!));
        expect(await checked(made), made.csv).toBe(!against && !s.rows.some((r) => r.blank));
      }
    }
  });
});

describe.each(Object.keys(DAMAGE))('%s', (name) => {
  it('leaves none of the sampled files checked when it is inside the file', async () => {
    expect(await stillChecked(name, 'inside', false)).toBe(0);
    expect(await stillChecked(name, 'inside', true)).toBe(0);
  });
  it.each(['first', 'last'] as const)('leaves none of the sampled files checked at the %s line between opening and closing lines', async (place) => {
    expect(await stillChecked(name, place, true)).toBe(0);
  });
});
