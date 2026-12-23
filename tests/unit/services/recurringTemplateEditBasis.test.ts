/**
 * #2049: what a recurring transaction template edit must be based on. The database only moves the version; this is where a
 * save is refused, with the sentence the user reads.
 */
import { describe, expect, it, vi } from 'vitest';

const rows = vi.hoisted(() => ({ value: [{ version: 3, date: '2027-02-28', frequency: 'monthly' }] as unknown[] }));
vi.mock('@/lib/neon', () => ({ sql: vi.fn(async () => rows.value) }));

import { sql } from '@/lib/neon';
import { assertTemplateEditBasis } from '@/modules/accounting/services/core/recurringTemplateEditBasis';

const check = (updates: Parameters<typeof assertTemplateEditBasis>[2]) => assertTemplateEditBasis('co', 'id', updates);

describe('a pause or a resume', () => {
  it.each([true, false])('isActive %s alone needs no version and reads nothing', async (isActive) => {
    vi.mocked(sql).mockClear();
    await expect(check({ isActive })).resolves.toBeUndefined();
    expect(sql).not.toHaveBeenCalled();
  });
});

describe('a pause or a resume from a stale list', () => {
  it.each([true, false])('isActive %s with an OLD version is not refused: a run must never stop someone pausing', async (isActive) => {
    vi.mocked(sql).mockClear();
    await expect(check({ isActive, version: 2 })).resolves.toBeUndefined();
    expect(sql).not.toHaveBeenCalled();
  });

  it('isActive with another field and an old version is still refused', async () => {
    await expect(check({ isActive: false, name: 'Renamed', version: 2 })).rejects.toMatchObject({ code: 'RECURRING_TEMPLATE_EDIT_CONFLICT' });
  });
});

describe('any other edit without a version', () => {
  it.each([
    { name: 'Renamed' }, { nextRunDate: '2027-03-31' }, { templateData: {} }, { frequency: 'weekly' as const },
    { autoPost: true }, { anchorDay: 28 }, { isActive: false, name: 'Renamed' },
  ])('%o is refused as out of date', async (updates) => {
    await expect(check(updates)).rejects.toMatchObject({ code: 'RECURRING_TEMPLATE_PAGE_OUTDATED' });
    await expect(check(updates)).rejects.toThrow(/Nothing was saved: .*version.*Reload the page/);
  });
});

describe('an edit from an older copy', () => {
  it('says the template has run or changed, where the new date is, and that typed input goes with the form', async () => {
    const refused = check({ version: 2, name: 'Renamed' });
    await expect(refused).rejects.toMatchObject({ code: 'RECURRING_TEMPLATE_EDIT_CONFLICT' });
    await expect(check({ version: 2, name: 'Renamed' })).rejects.toThrow(
      'Nothing was saved: this template has run or been changed since you opened it. Close this form and open the template again '
      + 'to see its new next run date. Copy anything you typed first: closing the form discards it.');
  });

  it('the current version passes', async () => {
    await expect(check({ version: 3, name: 'Renamed' })).resolves.toBeUndefined();
  });
});
