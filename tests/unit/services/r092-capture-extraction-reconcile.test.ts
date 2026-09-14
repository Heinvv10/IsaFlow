/**
 * R-092: a supplier invoice extraction whose own figures do not reconcile is
 * never approved unattended, and its draft never carries the lines read. The
 * K-072 reviewers' column pages and a model's misreads refuse; the honest
 * shapes — the other direction — still draft their lines as read.
 */
import { describe, expect, it } from 'vitest';
import { extractFromText } from '@/modules/accounting/services/core/ocrService';
import {
  buildInvoiceFromExtraction,
  unreconciledExtraction,
  UNRECONCILED_NOTE,
  VAT_UNREAD_NOTE,
} from '@/modules/accounting/services/core/aiInvoicePipelineService';
import type { ExtractedDocument, ExtractedLineItem } from '@/modules/accounting/types/documentCapture.types';

const H = (vendor: string) => `${vendor}\nTAX INVOICE\nDate: 2026-05-12\n`;
const li = (description: string, quantity: number | null, unitPrice: number | null, total: number | null): ExtractedLineItem =>
  ({ description, quantity, unitPrice, total, vatAmount: null, vatClassification: null, glAccountSuggestion: null });
const model = (o: Partial<ExtractedDocument>) => ({
  documentType: 'invoice', vendorName: 'V', date: '2026-05-12', referenceNumber: 'R1', vatRate: 15, lineItems: [], rawText: '',
  subtotal: null, vatAmount: null, totalAmount: null, confidence: 0.99, warnings: [], extractionMethod: 'vlm', ...o,
}) as ExtractedDocument;
const read = async (text: string) => ({ ...(await extractFromText(text)), extractionMethod: 'vlm' as const });

describe('R-092 — the column pages and misreads refuse, with one line at the net', () => {
  it.each([
    ['r34 Item Qty Excl VAT Incl + summary', `${H('Hardware Depot')}Item Qty Excl VAT Incl\nCement 50kg 10 1000.00 150.00 1150.00\n`
      + 'Paint 20L 1 1500.00 225.00 1725.00\nSub Total 2500.00\nVAT 15% 375.00\nTOTAL 2875.00\n', 2500, /487500\.00/],
    ['Qty Unit Price VAT Total', `${H('Widget World')}Description Qty Unit Price VAT Total\nWidget A 2 100.00 30.00 230.00\n`
      + 'Widget B 1 500.00 75.00 575.00\nSub Total 700.00\nVAT 105.00\nTotal 805.00\n', 700, /40500\.00/],
    ['r41 header row', `${H('Bosman Foods')}Item Qty Price VAT Total\nCooldrinks 1 1739.14 260.86 2000.00\n`
      + 'Brown bread 1 420.00 0.00 420.00\nTOTAL 2420.00\n', 2420, /453672\.06/],
  ])('%s', async (_tag, text, net, sum) => {
    const inv = buildInvoiceFromExtraction(await read(text), 'sup');
    expect(inv.reviewReason).toMatch(sum);
    expect(inv.items).toEqual([{ description: 'As per invoice', quantity: 1, unitPrice: net, taxRate: inv.taxRate }]);
    expect(inv.notes).toContain(`${UNRECONCILED_NOTE}${inv.reviewReason}.`);
  });

  it('a model that read the subtotal as the total (2 226.14 of 2 487.00)', () => {
    const inv = buildInvoiceFromExtraction(model({ subtotal: 2226.14, vatAmount: 260.86, totalAmount: 2226.14,
      lineItems: [li('Cooldrinks', 1, 1806.14, 1806.14), li('Brown bread', 1, 420, 420)] }), 'sup');
    expect(inv.reviewReason).toBe('the subtotal read (2226.14) plus the VAT read (260.86) is not the total read (2226.14)');
    expect(inv.items).toEqual([{ description: 'As per invoice', quantity: 1, unitPrice: 1965.28, taxRate: 15 }]);
  });

  it('a consistent pre-tax read whose page prints the total read plus its VAT', () => {
    const rawText = `${H('Bosman Foods')}Cooldrinks\nBrown bread\nSubtotal\nVAT\nTOTAL\n1806.14\n420.00\n2226.14\n260.86\n2487.00\n`;
    const doc = { subtotal: 1965.28, vatAmount: 260.86, totalAmount: 2226.14, lineItems: [li('Cooldrinks', 1, 1806.14, 1806.14), li('Brown bread', 1, 420, 420)] };
    expect(unreconciledExtraction({ ...doc, rawText })).toBe('the document prints 2487.00, the total read plus its VAT, so the total read excludes the VAT');
    // With no text there is nothing to see: a consistent misread of a photo is out of reach (the residual risk).
    expect(unreconciledExtraction({ ...doc, rawText: '' })).toBeNull();
  });

  it.each([
    ['shifted columns (qty 1000 x 150)', { subtotal: 2500, vatAmount: 375, totalAmount: 2875, lineItems: [li('Cement', 1000, 150, 1150)] }],
    ['a line short of the net (one dropped)', { subtotal: 2500, vatAmount: 375, totalAmount: 2875, lineItems: [li('Cement', 10, 100, 1000)] }],
    ['a discount line the draft cannot carry', { subtotal: 900, vatAmount: 135, totalAmount: 1035, lineItems: [li('Cement', 10, 100, 1000), li('Discount', 1, -100, -100)] }],
    ['a subtotal that is the total, VAT beside it', { subtotal: 2875, vatAmount: 375, totalAmount: 2875 }],
    ['no VAT read and a subtotal under the total', { subtotal: 1000, vatAmount: null, totalAmount: 1150 }],
  ])('%s', (_tag, doc) => {
    expect(unreconciledExtraction(doc)).not.toBeNull();
  });

  it('no VAT read, subtotal under the total: both notes, the reason names the missing VAT', () => {
    const inv = buildInvoiceFromExtraction(model({ subtotal: 1000, totalAmount: 1150 }), 'sup');
    expect(inv.reviewReason).toBe('the subtotal read (1000.00) is not the total read (1150.00), and no VAT was read to explain it');
    expect(inv.notes).toBe(`${VAT_UNREAD_NOTE} ${UNRECONCILED_NOTE}${inv.reviewReason}.`);
    expect(inv.items).toEqual([{ description: 'As per invoice', quantity: 1, unitPrice: 1150, taxRate: 0 }]);
  });
});

describe('R-092 — the other direction: honest shapes draft their lines as read', () => {
  it.each([
    ['a code column', `${H('Build It')}Code Description Qty Price Total\nA123 Cement 50kg 10 95.00 950.00\nB456 River sand 1 450.00 450.00\nSub Total 1400.00\nVAT 15% 210.00\nTotal 1610.00\n`, 2],
    ['thousands separators', `${H('Dulux Centre')}Description Qty Price Total\nPaint 20L 2 1,500.00 3,000.00\nSub Total 3,000.00\nVAT 450.00\nTotal 3,450.00\n`, 1],
    ['three priced lines', `${H('Office Nation')}Desk 2 1500.00 3000.00\nChair 4 400.00 1600.00\nLamp 2 200.00 400.00\nSub Total 5000.00\nVAT 15% 750.00\nTotal 5750.00\n`, 3],
    ['a decimal quantity', `${H('Engen Linden')}Diesel 40.5 22.00 891.00\nSub Total 891.00\nVAT 133.65\nTotal 1024.65\n`, 1],
    ['VAT-inclusive lines under an inclusive total', `${H('Mugg and Bean')}Coffee 2 25.00 50.00\nMuffin 1 65.00 65.00\nTotal 115.00\nVAT @ 15% 15.00\n`, 2],
  ])('%s', async (_tag, text, count) => {
    const inv = buildInvoiceFromExtraction(await read(text), 'sup');
    expect(inv.reviewReason).toBeUndefined();
    expect(inv.items).toHaveLength(count);
    expect(inv.items.every((i) => i.description !== 'As per invoice')).toBe(true);
  });

  it.each([
    ['net lines', { subtotal: 2500, vatAmount: 375, totalAmount: 2875, lineItems: [li('A', 10, 100, 1000), li('B', 1, 1500, 1500)] }],
    ['gross lines', { subtotal: 2500, vatAmount: 375, totalAmount: 2875, lineItems: [li('A', 10, 115, 1150), li('B', 1, 1725, 1725)] }],
    ['totals-only lines', { subtotal: 1000, vatAmount: 150, totalAmount: 1150, lineItems: [li('Labour', null, null, 600), li('Materials', null, null, 400)] }],
    ['no subtotal read', { subtotal: null, vatAmount: 150, totalAmount: 1150, lineItems: [li('Service', 1, 1000, 1000)] }],
    ['a zero-quantity note line the route skips', { subtotal: 1000, vatAmount: 150, totalAmount: 1150, lineItems: [li('Service', 1, 1000, 1000), li('Back order', 0, 50, 0)] }],
    ['a VAT-free bill with no VAT read', { subtotal: 1000, vatAmount: null, totalAmount: 1000, lineItems: [li('Garden service', 1, 1000, 1000)] }],
  ])('a model\'s %s', (_tag, doc) => {
    expect(unreconciledExtraction(doc)).toBeNull();
  });
});

describe('R-092 — the tolerances', () => {
  it('a unit price printed to the cent: half a cent per unit passes, beyond it refuses', () => {
    const doc = (unitPrice: number, quantity: number) => ({ subtotal: 100, vatAmount: 15, totalAmount: 115, lineItems: [li('Nails', quantity, unitPrice, 100)] });
    expect(unreconciledExtraction(doc(14.29, 7))).toBeNull(); // 100.03: 3 cents, slack 1 + 4
    expect(unreconciledExtraction(doc(100.02, 1))).toBeNull(); // 2 cents, slack 1 + 1
    expect(unreconciledExtraction(doc(100.03, 1))).not.toBeNull(); // 3 cents, slack 2
  });

  it('subtotal + VAT = total to the cent', () => {
    expect(unreconciledExtraction({ subtotal: 1000.01, vatAmount: 150, totalAmount: 1150 })).toBeNull();
    expect(unreconciledExtraction({ subtotal: 1000.02, vatAmount: 150, totalAmount: 1150 })).not.toBeNull();
  });

  it('the pre-tax tripwire matches the total plus VAT to the cent, and only with a VAT read', () => {
    const doc = (rawText: string, vatAmount: number | null) => ({ subtotal: null, vatAmount, totalAmount: 1000, rawText });
    expect(unreconciledExtraction(doc('Service 1000.00\nTotal 1000.00\nPay 1150.01', 150))).not.toBeNull();
    expect(unreconciledExtraction(doc('Service 1000.00\nTotal 1000.00\nPay 1150.02', 150))).toBeNull();
    expect(unreconciledExtraction(doc('Service 1000.00\nTotal 1000.00\nPay 1150.00', null))).toBeNull();
  });
});
