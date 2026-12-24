import { describe, expect, it } from 'vitest';
import { cancelConsequence, unclearText } from '@/modules/accounting/services/payroll/payrollOnceOffUnclearText';

describe('once-offs a run cannot tell apart: what the user is told', () => {
  it('asks about the pair', () => {
    expect(unclearText('A B', 'R 120,00', ['3 Feb 2026', '10 Feb 2026'], 1)).toBe(
      'A B has two once-offs of R 120,00 (3 Feb 2026 and 10 Feb 2026), but only one was paid. If the other is no longer owed, cancel one of them. '
      + 'If it is still owed, cancel one of them and enter it again with a new date.');
  });

  it('counts them where there are more than two', () => {
    expect(unclearText('A B', 'R 120,00', ['3 Feb 2026', '4 Feb 2026', '10 Feb 2026'], 1)).toBe(
      'A B has 3 once-offs of R 120,00 (3 Feb 2026, 4 Feb 2026 and 10 Feb 2026), but only 1 was paid. If the others are no longer owed, cancel 2 of them. '
      + 'If any are still owed, cancel 2 of them and enter what is still owed again with a new date.');
    expect(unclearText('A B', 'R 1,00', ['a', 'b', 'c'], 2)).toContain('but only 2 were paid. If the others are no longer owed, cancel 1 of them.');
  });

  it('says what a cancel leaves', () => {
    expect(cancelConsequence('R 120,00', 1, 1)).toBe(
      'After this, one payment of R 120,00 counts for the remaining once-off. Nothing more is paid unless you enter it again.');
    expect(cancelConsequence('R 120,00', 2, 2)).toBe(
      'After this, 2 payments of R 120,00 count for the remaining once-offs. Nothing more is paid unless you enter it again.');
    expect(cancelConsequence('R 120,00', 2, 1)).toBe(
      'After this, 2 once-offs of R 120,00 are left and 1 was paid: cancel 1 more. Nothing more is paid unless you enter it again.');
  });
});
