/** #1662 link again: a caller who may not read the change history is told the numbers changed, so nothing counts as checked. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sql = vi.hoisted(() => vi.fn());
vi.mock('@/lib/neon', () => ({ sql }));

import { payrollIdentityChangedSince } from '@/modules/accounting/services/core/entityChanges/entityChangeQuery';

const ask = () => payrollIdentityChangedSince('co', 'employee', '2026-11-02 10:00:00+02');

describe('payrollIdentityChangedSince', () => {
  beforeEach(() => sql.mockReset());

  it('is true without reading the history when the caller may not read it', async () => {
    sql.mockResolvedValueOnce([{ can_read: false }]);
    await expect(ask()).resolves.toBe(true);
    expect(sql).toHaveBeenCalledTimes(1);
  });

  it('is what the history says for a caller who may', async () => {
    sql.mockResolvedValueOnce([{ can_read: true }]).mockResolvedValueOnce([]);
    await expect(ask()).resolves.toBe(false);
    sql.mockResolvedValueOnce([{ can_read: true }]).mockResolvedValueOnce([{ '?column?': 1 }]);
    await expect(ask()).resolves.toBe(true);
  });
});
