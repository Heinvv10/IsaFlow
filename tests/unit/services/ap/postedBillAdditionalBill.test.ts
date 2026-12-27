/** No additional bill is offered for a foreign-currency or reverse-charge bill: the currency switch makes no difference. */
import { describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ bill: {} as Record<string, unknown>, on: false }));
vi.mock('@/lib/neon', () => ({ sql: vi.fn(async () => [db.bill]) }));
vi.mock('@/modules/accounting/services/shared/documentCurrency', () => ({
  loadCompanyCurrency: vi.fn(async () => ({ functionalCurrency: 'ZAR', fxDocumentsEnabled: db.on })),
}));

import { additionalBillNotOffered } from '@/modules/accounting/services/ap/postedBillAdditionalBill';

const own = { is_drc: false, currency_code: 'ZAR', currency: 'ZAR' };

describe.each([false, true])('additionalBillNotOffered, currency switch %s', (on) => {
  it.each([
    ['a foreign bill', { currency_code: 'USD' }, true],
    ['a foreign bill named only by the legacy column', { currency: 'eur' }, true],
    ['a reverse-charge bill', { is_drc: true }, true],
    ['a bill in the company currency', {}, false],
    ['a bill naming no currency', { currency_code: null, currency: null }, false],
  ])('%s', async (_what, over, notOffered) => {
    db.on = on;
    db.bill = { ...own, ...over };
    expect(await additionalBillNotOffered('c', 'b')).toBe(notOffered);
  });
});
