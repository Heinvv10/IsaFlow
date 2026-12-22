/**
 * The amount check against invented statements with one line changed. A changed line inside a file must never leave it
 * checked. The first and last lines have a neighbour on one side only; opening and closing lines hold them.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { parseStatement } from '@/modules/accounting/services/bank/bankStatementParseService';
import { DAMAGE, file, random, statement } from './bankStatementAmountCheck.damage';

const KINDS = ['any', 'recurring', 'closes where it opened', 'blank balances'] as const;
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
        const made = file(statement(rand, kind, anchored));
        expect(await checked(made), made.csv).toBe(true);
      }
    }
  });
});

describe.each(Object.keys(DAMAGE))('%s', (name) => {
  it('never leaves a file checked when it is inside the file', async () => {
    expect(await stillChecked(name, 'inside', false)).toBe(0);
    expect(await stillChecked(name, 'inside', true)).toBe(0);
  });
  it.each(['first', 'last'] as const)('never leaves a file checked at the %s line between opening and closing lines', async (place) => {
    expect(await stillChecked(name, place, true)).toBe(0);
  });
});
