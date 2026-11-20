/**
 * #1653: the CC2 options for a bank row are exactly the active children (by FNO) of the chosen CC1.
 * Two CC1s so a filter that returns everything, or nothing, for either one fails.
 */
import { describe, expect, it } from 'vitest';
import { cc2OptionsForCc1, cc1ForCc2Pick } from '@/components/accounting/bankTx/bankTxDimensionFilter';
import type { SelectOption } from '@/components/accounting/bankTx/bankTxTypes';

const CC2: SelectOption[] = [
  { id: 'p1', code: 'P1', name: 'Project one', fnoId: 'fno-a' },
  { id: 'p2', code: 'P2', name: 'Project two', fnoId: 'fno-a' },
  { id: 'p3', code: 'P3', name: 'Project three', fnoId: 'fno-b' },
  { id: 'ho-bank', code: 'HO-BANK', name: 'Bank charges', fnoId: 'fno-head-office' },
  { id: 'orphan', code: 'ORPH', name: 'No parent' },
];

describe('cc2OptionsForCc1', () => {
  it('lists exactly the children of the chosen CC1', () => {
    expect(cc2OptionsForCc1(CC2, 'fno-a').map(o => o.id)).toEqual(['p1', 'p2']);
    expect(cc2OptionsForCc1(CC2, 'fno-b').map(o => o.id)).toEqual(['p3']);
  });
  it('lists a new overhead CC2 under Head Office', () => {
    expect(cc2OptionsForCc1(CC2, 'fno-head-office').map(o => o.id)).toEqual(['ho-bank']);
  });
  it('lists nothing for a CC1 with no children', () => {
    expect(cc2OptionsForCc1(CC2, 'fno-empty')).toEqual([]);
  });
  it('lists every CC2 when no CC1 is chosen', () => {
    expect(cc2OptionsForCc1(CC2, undefined)).toHaveLength(5);
    expect(cc2OptionsForCc1(CC2, '')).toHaveLength(5);
  });
});

describe('cc1ForCc2Pick', () => {
  it('returns the CC2 parent CC1', () => expect(cc1ForCc2Pick(CC2, 'p3')).toBe('fno-b'));
  it('returns undefined for no pick or an orphan', () => {
    expect(cc1ForCc2Pick(CC2, '')).toBeUndefined();
    expect(cc1ForCc2Pick(CC2, 'orphan')).toBeUndefined();
  });
});
