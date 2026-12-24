/**
 * A connected assistant does not approve a draft raised from a reading that needs a person: whatever the draft now holds,
 * the reading is what says so.
 */
import { beforeEach, expect, it, vi } from 'vitest';
import { mockUnsafe } from '../../helpers/sqlFragmentMock';
vi.mock('@/lib/neon', () => ({ sql: Object.assign(vi.fn(), { unsafe: mockUnsafe }) }));
import { sql } from '@/lib/neon';
import { CAPTURED_LINES_NEED_CHECK_REASON, invoiceVatRefusals } from '@/modules/accounting/services/capture/capturedVatEvidence';

const line = (amount: number) => ({ description: 'Cable', quantity: 1, unitPrice: amount, total: amount, vatAmount: null, vatClassification: 'standard' });
const reading = (subtotal: number, total: number, lines = [line(subtotal)]) =>
  ({ vatAmount: 300, vatRate: 15, subtotal, totalAmount: total, lineItems: lines });
/** A draft as it stands now, with the reading it was raised from. */
async function refusal(extracted: unknown, stored = { subtotal: 2000, total_amount: 2300 }) {
  vi.mocked(sql).mockResolvedValue([{ id: 'b1', tax_amount: 300, ...stored, extracted_data: extracted, vendor_name: 'Vendor', supplier_name: 'Vendor' }] as never);
  return (await invoiceVatRefusals('c1', ['b1'])).get('b1');
}
beforeEach(() => vi.resetAllMocks());

it('lets a draft through whose lines were read and add up: the control', async () => {
  expect(await refusal(reading(2000, 2300))).toBeUndefined();
});

it.each([
  ['its lines could not be made out', reading(2000, 2300, [line(300)])],
  ['its read net and VAT missed the total, even once the draft has been corrected', reading(2000, 2500)],
])('refuses a draft when %s', async (_which, extracted) => {
  expect(await refusal(extracted)).toBe(CAPTURED_LINES_NEED_CHECK_REASON);
});

it('names the three figures while the draft itself still misses its total', async () => {
  expect(await refusal(reading(2000, 2500), { subtotal: 2000, total_amount: 2500 })).toMatch(/net R.2.000[,.]00 plus VAT R.300[,.]00.*total is R.2.500[,.]00/);
});
