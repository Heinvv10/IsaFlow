/**
 * A CHANGED edit of a LEGACY recurring invoice template re-prices every line in whole cents, so a line the edit leaves as
 * stored whose quantity or price holds more than 2 decimals is refused at that line (a 400 naming the figure and what it
 * bills now), never re-priced silently. An untouched (name-only) save keeps such a template as it is, and a change to
 * that line itself is priced as any change.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/neon', () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => (strings.join('?').includes('FROM companies co')
    ? [{ vat_period: 'bi-monthly', vat_system_type: 'invoice', customer_vat: null }] : [])),
}));
vi.mock('@/modules/accounting/services/ar/invoiceLineCodingGuard', () => ({ assertLineAccountIds: vi.fn() }));

import { priceRecurringLines } from '@/modules/accounting/services/ar/recurringInvoiceLineVat';
import { LineValidationError } from '@/modules/accounting/services/ar/quoteLineChecks';
import { subCentUntouchedLine } from '@/modules/accounting/services/ar/recurringLineKey';

const S = ' '; // formatMoney's non-breaking space
const legacy = (lines: Record<string, unknown>[], subtotal: number) => ({
  amounts_are: null, subtotal, tax_amount: Math.round(subtotal * 15) / 100, total_amount: subtotal + Math.round(subtotal * 15) / 100, tax_rate: 15, line_items: lines,
});
const units = { description: 'Units', quantity: 1000, unitPrice: 1.005 };
const fee = { description: 'Fee', quantity: 1, unitPrice: 100 };
const edit = (lines: unknown[], stored: Record<string, unknown>) =>
  priceRecurringLines('co', { clientId: 'c1', date: '2026-12-01', lines, amountsAre: undefined, stored });

beforeEach(() => { vi.clearAllMocks(); });

describe('a changed edit of a legacy template with an untouched line of more than 2 decimals', () => {
  it('is refused at that line, in plain words with the figure and what it bills now', async () => {
    const err = await edit([units, { ...fee, unitPrice: 200 }], legacy([units, fee], 1105)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LineValidationError);
    expect((err as Error).message).toBe(`Line 1 has a price with more than 2 decimals (R${S}1.005). It is billed at R${S}1${S}005.00 now. `
      + `Enter a quantity and a price in whole cents that give the amount you want, for example 1 x R${S}1${S}005.00.`);
  });
  it('names a quantity of more than 2 decimals, and the line by the number the form shows (lineNo)', async () => {
    const hours = { description: 'Hours', quantity: 1.255, unitPrice: 1000 };
    await expect(edit([{ ...fee, unitPrice: 200, lineNo: 1 }, { ...hours, lineNo: 3 }], legacy([fee, hours], 1355)))
      .rejects.toThrow(`Line 3 has a quantity with more than 2 decimals (1.255). It is billed at R${S}1${S}255.00 now.`);
  });
  it('a name-only save (lines resent as stored) keeps the template as it is', async () => {
    const stored = legacy([units, fee], 1105);
    expect(await edit([units, fee], stored)).toMatchObject({ kept: true, keptPlan: null, subtotal: 1105, amountsAre: null });
  });
  it('a change to that line itself is priced as any change (R1.005 -> R1.01)', async () => {
    expect(await edit([{ ...units, unitPrice: 1.01 }, fee], legacy([units, fee], 1105))).toMatchObject({ kept: false, subtotal: 1110 });
  });
  it('the rule itself: both figures wide are named together; a line not left as stored, or within 2 places, is not judged', () => {
    const both = { description: 'Both', quantity: 1.255, unitPrice: 1.005 };
    expect(subCentUntouchedLine([both], [both], (i) => i + 1)?.message).toMatch(new RegExp(`^Line 1 has a quantity and a price with more than 2 decimals \\(1\\.255 x R${S}1\\.005\\)`));
    expect(subCentUntouchedLine([{ ...both, unitPrice: 1.01 }], [both], (i) => i + 1)).toBeNull();
    expect(subCentUntouchedLine([fee, { ...fee, unitPrice: 1.5 }], [fee, { ...fee, unitPrice: 1.5 }], (i) => i + 1)).toBeNull();
  });
});
