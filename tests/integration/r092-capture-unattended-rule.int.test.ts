/**
 * R-092 round 2 (blind review of 4b92ccadc), proved against the DB by outcome.
 *
 * HIGH-1: `capture/[id]/post` drafts now carry lines, so an MCP approve tool
 * could post a draft the route REFUSED — a credit note as a purchase, a
 * fallback read, a VAT the page does not print. Both tools now recompute the
 * routes' one unattended rule (`captureApprovalRefusal`) from the STORED
 * extraction. HIGH-2: a subtotal read as the total with no subtotal read. MEDIUM-1:
 * a unit price's rounding drafted lines above the net, which nobody could
 * approve. LOW-1: a discount read as a negative line refused an honest invoice.
 * The reviewer's pages (`agents/rev-r092a/corpus-data.ts`).
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { li, r092CaptureFixture } from './helpers/r092CaptureFixture';

assertDisposable();
const F = r092CaptureFixture('r092b', ['Hardware Depot', 'Steel Merchants', 'Fastener Supplies', 'Office Furniture Direct']);
beforeAll(F.setUp);
afterAll(F.tearDown);

const P1 = (ref: string) => `Hardware Depot\nTAX INVOICE\nInvoice No: ${ref}\nDate: 2026-05-04\nDescription Qty Unit Excl VAT Incl\n`
  + 'Cement 50kg 10 95.00 142.50 1092.50\nRiver Sand 2 150.00 45.00 345.00\nSub Total 1250.00\nVAT 15% 187.50\nTOTAL 1437.50\n';
const P9 = 'Hardware Depot\nCREDIT NOTE\nCredit Note No: CN7\nDate: 2026-05-22\nReturned Cement 50kg 2 95.00 190.00\nSub Total 190.00\n'
  + 'VAT 15% 28.50\nTotal Credit 218.50\n';
const P5 = 'Steel Merchants\nTAX INVOICE  Page 1 of 2\nInvoice SM9 Date 2026-05-14\nDescription Qty Price Amount\nSteel Beam 5 400.00 2000.00\n'
  + 'Roof Sheet 3 1000.00 3000.00\nCarried forward 5000.00\nSteel Merchants  Page 2 of 2\nBrought forward 5000.00\nGutter Set 1 2000.00 2000.00\n'
  + 'Fixings 4 250.00 1000.00\nSubtotal 8000.00\nVAT 15% 1200.00\nTotal Due 9200.00\n';
const P6 = 'Fastener Supplies\nTAX INVOICE\nInvoice FS3 Date 2026-05-16\nDescription Qty Unit Price Amount\nM8 Bolts 1000 0.36 355.00\n'
  + 'Washers 500 0.09 42.50\nDelivery 1 2.00 2.00\nSubtotal 399.50\nVAT 15% 59.93\nTotal 459.43\n';
const P4 = 'Office Furniture Direct\nTAX INVOICE\nInvoice OF1  Date 2026-05-12\nDescription Qty Unit Price Line Total\nOffice Chair 2 1200.00 2400.00\n'
  + 'Desk 1 1800.00 1800.00\nLess: Trade Discount 10% -420.00\nSubtotal 3780.00\nVAT 15% 567.00\nTotal 4347.00\n';
const p1net = [li('Cement 50kg', 10, 95, 950), li('River Sand', 2, 150, 300)];
const low = { confidence: 0.5 }; // capture/[id]/post drafts it for a person, whatever the rule says

it.each([
  ['p9a a credit note typed credit_note', { documentType: 'credit_note', subtotal: 190, vatAmount: 28.5, totalAmount: 218.5, rawText: P9,
    lineItems: [li('Returned Cement 50kg', 2, 95, 190)] }, '2026-05-22', /credit note/],
  ['p9b the same credit note typed invoice', { documentType: 'invoice', subtotal: 190, vatAmount: 28.5, totalAmount: 218.5, rawText: P9,
    lineItems: [li('Returned Cement 50kg', 2, 95, 190)] }, '2026-06-02', /credit note/],
  ['p1 honest, but read by the text fallback', { subtotal: 1250, vatAmount: 187.5, totalAmount: 1437.5, rawText: P1('HD1'),
    lineItems: p1net, extractionMethod: 'regex' }, '2026-05-04', /text fallback/],
  ['p1f a photo read at its subtotal (VAT 187.50 inside 1 250), no subtotal read', { subtotal: null, vatAmount: 187.5, totalAmount: 1250,
    rawText: '', lineItems: p1net }, '2026-05-06', /more than a VAT-inclusive total/],
  ['p5c page 1 of 2 with a derived VAT the page does not print', { subtotal: 4347.83, vatAmount: 652.17, totalAmount: 5000, rawText: P5,
    lineItems: [li('Steel Beam', 5, 400, 2000), li('Roof Sheet', 3, 1000, 3000)] }, '2026-05-14', /not one the document states/],
])('HIGH-1/2 %s: capture/[id]/post drafts it, and both MCP approve tools refuse it — nothing posts', async (_tag, extracted, date, reason) => {
  const draft = await F.viaPost(await F.seed({ ...extracted, ...low, vendorName: 'Hardware Depot', date }));
  expect(draft.status).toBe('draft');
  await F.expectAgentRefused(draft.id, reason);
});

it('HIGH-1 the same pages through ai-invoice-pipeline are drafts too, and refused to an agent', async () => {
  const draft = await F.viaPipeline(await F.seed({ documentType: 'credit_note', subtotal: 190, vatAmount: 28.5, totalAmount: 218.5,
    rawText: P9.replace('CN7', 'CN8'), vendorName: 'Hardware Depot', date: '2026-06-22', lineItems: [li('Returned Cement 50kg', 2, 95, 190)] }));
  expect(draft.status).toBe('draft');
  await F.expectAgentRefused(draft.id, /credit note/);
});

it('the other direction: the honest p1 page, read by the model, is approved by an agent and posts the document', async () => {
  const draft = await F.viaPost(await F.seed({ subtotal: 1250, vatAmount: 187.5, totalAmount: 1437.5, rawText: P1('HD2'),
    lineItems: p1net, ...low, vendorName: 'Hardware Depot', date: '2026-07-04' }));
  expect(draft).toMatchObject({ status: 'draft', lines: [300, 950] });
  const res = await F.approveAsAgent(draft.id);
  expect(res.isError ?? false, res.content[0]!.text).toBe(false);
  expect(await F.journal(draft.id)).toEqual([{ subtype: 'default_expense', dr: 1250, cr: 0 },
    { subtype: 'payable', dr: 0, cr: 1437.5 }, { subtype: 'vat_input', dr: 187.5, cr: 0 }]);
});

it.each([['a photo', ''], ['the page', P6]])('MEDIUM-1 p6 (M8 Bolts 1000 0.36 355.00) as %s: drafted at the printed line totals, a person approves it', async (tag, rawText) => {
  const draft = await F.viaPost(await F.seed({ subtotal: 399.5, vatAmount: 59.93, totalAmount: 459.43, rawText, ...low,
    vendorName: 'Fastener Supplies', date: tag === 'a photo' ? '2026-05-16' : '2026-06-16',
    lineItems: [li('M8 Bolts', 1000, 0.36, 355), li('Washers', 500, 0.09, 42.5), li('Delivery', 1, 2, 2)] }));
  expect(draft).toMatchObject({ status: 'draft', lines: [2, 42.5, 355] });
  const approved = await F.approveAsPerson(draft.id);
  expect(approved.statusCode, JSON.stringify(approved.body)).toBe(200);
  expect(await F.journal(draft.id)).toEqual([{ subtype: 'default_expense', dr: 399.5, cr: 0 },
    { subtype: 'payable', dr: 0, cr: 459.43 }, { subtype: 'vat_input', dr: 59.93, cr: 0 }]);
});

it('LOW-1 p4a an honest invoice with a discount read as a negative line is approved, as one line at its net', async () => {
  const approved = await F.viaPipeline(await F.seed({ subtotal: 3780, vatAmount: 567, totalAmount: 4347, rawText: P4,
    vendorName: 'Office Furniture Direct', date: '2026-05-12',
    lineItems: [li('Office Chair', 2, 1200, 2400), li('Desk', 1, 1800, 1800), li('Less: Trade Discount 10%', 1, -420, -420)] }));
  expect(approved).toMatchObject({ status: 'approved', total: 4347, tax: 567, lines: [3780], notes: null });
});
