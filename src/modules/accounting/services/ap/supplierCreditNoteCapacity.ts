/** What of a bill is still to credit, and what a supplier credit note takes of it. */
import { sql, withSavepoint } from '@/lib/neon';
import { formatMoney } from '@/lib/money/formatMoney';
import { fmtDate } from '@/lib/fmtDate';
import { standardVatRatePctOn } from '@/lib/vat/standardRate';
import { assertApprovalCleared, ApprovalRequiredError, describeApprovalGate } from '../gl/approvalGate';
import { round2 } from '../shared/autoAllocateStrategy';
import { SupplierCreditNoteRefusal } from './supplierCreditNoteRefusal';
import { supplierBillKind } from './supplierOpeningBill';
import { noteVatOnBill, vatOn } from './supplierCreditVatCents';

export interface BillLeft {
  net: number; vat: number;
  /** The bill's total less the posted notes' totals, and whether the bill's own header carries VAT: an opening balance is judged on these. */
  gross: number; headerVat: boolean; billDate: Date | string;
  /** The bill's own lines of some value: each was rounded on its own. */
  lines?: number;
}

/**
 * What of the bill is still to credit: its own figures less what the posted supplier notes took FROM IT. A note's excess went to
 * the note's own account, so it takes no net from the bill, and only the VAT on that excess (excess x rate) is left out: the rest
 * of its VAT is the bill's, the same split `overBillProblem` allows. On an opening balance every note counts whole.
 */
export async function billLeftToCredit(
  companyId: string, billId: string, exceptNoteId: string | null = null, openingBalance = false,
): Promise<BillLeft> {
  const rows = (await sql`
    -- A bill brought in with a total only (no subtotal) is taken as its total less its VAT.
    SELECT COALESCE(NULLIF(si.subtotal, 0), si.total_amount - COALESCE(si.tax_amount, 0)) AS bill_net, si.tax_amount AS bill_vat,
           si.total_amount AS bill_total, si.invoice_date,
           (SELECT COUNT(*) FROM supplier_invoice_items i WHERE i.supplier_invoice_id = si.id AND i.line_total <> 0) AS bill_lines, cn.subtotal, cn.tax_amount, cn.credit_date, x.excess
    FROM supplier_invoices si
    LEFT JOIN credit_notes cn ON cn.supplier_invoice_id = si.id AND cn.company_id = si.company_id AND cn.type = 'supplier'
      AND cn.status NOT IN ('draft', 'cancelled') AND cn.id IS DISTINCT FROM ${exceptNoteId}::UUID
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(a.amount), 0) AS excess FROM credit_note_expense_allocations a
      WHERE a.company_id = cn.company_id AND a.credit_note_id = cn.id AND a.is_excess
    ) x ON TRUE
    WHERE si.id = ${billId}::UUID AND si.company_id = ${companyId}::UUID
  `) as Record<string, unknown>[];
  const bill = rows[0];
  let net = Number(bill?.bill_net ?? 0);
  let vat = Number(bill?.bill_vat ?? 0);
  let gross = Number(bill?.bill_total ?? 0);
  for (const note of rows) {
    if (!note.credit_date) continue; // no posted note against the bill
    const excess = openingBalance ? 0 : Number(note.excess ?? 0);
    const onExcess = vatOn(excess, standardVatRatePctOn(note.credit_date as Date | string));
    net -= Number(note.subtotal) - excess;
    vat -= Math.max(0, Number(note.tax_amount ?? 0) - onExcess);
    gross -= Number(note.subtotal) + Number(note.tax_amount ?? 0);
  }
  return {
    net: Math.max(0, round2(net)), vat: Math.max(0, round2(vat)), gross: Math.max(0, round2(gross)),
    headerVat: Number(bill?.bill_vat ?? 0) > 0, billDate: (bill?.invoice_date ?? new Date()) as Date | string,
    lines: Number(bill?.bill_lines ?? 0),
  };
}

export interface NoteFigures { net: number; vat: number; hasAccount: boolean; creditDate: string }

/** An opening balance's VAT share of a gross figure, in rands, at the bill's date's rate. */
function openingShare(left: BillLeft, gross: number): number {
  const vatPct = standardVatRatePctOn(left.billDate);
  return Math.round(Math.round(gross * 100) * vatPct / (100 + vatPct)) / 100;
}

/**
 * An opening balance's note goes wholly to the chosen account, so an account would never stop a second full credit: the notes
 * together take no more than the bill's total, ever. A header with VAT is the cap for the VAT; a header without says nothing, and
 * the VAT may be at most the standard-rate share of the note.
 */
function openingProblemWithFigures(left: BillLeft, note: NoteFigures): string | null {
  if (round2(note.net + note.vat) > left.gross) {
    return `This opening balance bill can still take ${formatMoney(left.gross)}. Lower the amount, or credit the rest without naming the bill.`;
  }
  // One cent: a note priced line by line can round above the share of its total.
  const most = left.headerVat ? left.vat : round2(openingShare(left, note.net + note.vat) + 0.01);
  if (round2(note.vat) <= most) return null;
  return `This credit can carry at most ${formatMoney(left.headerVat ? most : openingShare(left, note.net + note.vat))} VAT on this bill. Lower the VAT on this credit note.`;
}

/** The VAT the note takes on this bill: what its lines come to, or the bill's last cents where rounding is the only difference. */
export function billNoteVat(left: BillLeft, note: NoteFigures, openingBalance: boolean, lines: number): number {
  if (lines === 0) return note.vat; // a mirrored VAT stays as it is
  if (!openingBalance) return noteVatOnBill(left, note, lines);
  const cents = (rand: number) => Math.round(rand * 100);
  // A gross a cent or so above what is left is rounding too: it comes off the VAT.
  const above = cents(note.net + note.vat) - cents(left.gross);
  const vat = above > 0 && above <= lines && cents(note.vat) >= above ? (cents(note.vat) - above) / 100 : note.vat;
  if (!left.headerVat) return vat;
  const over = cents(vat) - cents(left.vat);
  const takesTheRest = cents(note.net) + cents(left.vat) === cents(left.gross);
  return vat > 0 && Math.abs(over) <= lines && (over > 0 || takesTheRest) ? left.vat : vat;
}

/**
 * Why the note is for more than this bill can still take, or null. Without an account of its own it may exceed neither the net
 * nor the VAT that is left: nothing falls to a default account. With one, the excess goes there, and VAT beyond the bill's is
 * allowed only as the VAT on that excess.
 */
export function overBillProblem(left: BillLeft, note: NoteFigures, openingBalance = false): string | null {
  if (openingBalance) return openingProblemWithFigures(left, note);
  const can = `This bill can still take ${formatMoney(left.net)} excluding VAT and ${formatMoney(left.vat)} VAT.`;
  const excess = Math.max(0, round2(note.net - left.net));
  if (excess > 0 && !note.hasAccount) return `${can} Choose an account for the rest (glAccountId, MCP gl_account_id), or lower the amount.`;
  const onExcess = vatOn(excess, standardVatRatePctOn(note.creditDate));
  if (round2(note.vat) > round2(left.vat + onExcess)) return `${can} Lower the VAT on this credit note.`;
  return null;
}

/** What the note takes of the bill as it stands now. */
export async function settledNoteVat(
  companyId: string, billId: string, note: NoteFigures, noteId: string | null, lines: number,
): Promise<{ vat: number; opening: boolean; left: BillLeft }> {
  const opening = await supplierBillKind(companyId, billId) === 'opening';
  const left = await billLeftToCredit(companyId, billId, noteId, opening);
  return { vat: billNoteVat(left, note, opening, lines), opening, left };
}

/** `lines`: how many rounded lines the note's VAT is made of; 0 for a VAT figure that must stay as it is. */
export async function assertWithinBill(
  companyId: string, billId: string, note: NoteFigures, noteId: string | null = null, lines = 1,
): Promise<number> {
  const { vat, opening, left } = await settledNoteVat(companyId, billId, note, noteId, lines);
  const problem = overBillProblem(left, { ...note, vat }, opening);
  if (problem) throw new SupplierCreditNoteRefusal(noteId ? `${problem} Cancel this draft and raise it again.` : problem);
  return vat;
}

/** A draft as stored; null when it is not a supplier draft linked to a bill. `lines` is 0 for a mirrored VAT. */
async function draftOnBill(companyId: string, noteId: string, lock: boolean) {
  const [n] = (lock
    ? await sql`SELECT supplier_invoice_id, subtotal, tax_amount, gl_account_id, credit_date, vat_basis FROM credit_notes
        WHERE id = ${noteId}::UUID AND company_id = ${companyId}::UUID AND type = 'supplier' AND status = 'draft' FOR UPDATE`
    : await sql`SELECT supplier_invoice_id, subtotal, tax_amount, gl_account_id, credit_date, vat_basis FROM credit_notes
        WHERE id = ${noteId}::UUID AND company_id = ${companyId}::UUID AND type = 'supplier' AND status = 'draft'`) as Record<string, unknown>[];
  if (!n?.supplier_invoice_id) return null;
  const creditDate = n.credit_date as Date | string;
  return {
    billId: String(n.supplier_invoice_id),
    lines: (n.vat_basis ?? 'rate') === 'rate' ? 1 : 0,
    note: { net: Number(n.subtotal), vat: Number(n.tax_amount ?? 0), hasAccount: !!n.gl_account_id,
      creditDate: creditDate instanceof Date ? fmtDate(creditDate)! : String(creditDate).slice(0, 10) } satisfies NoteFigures,
  };
}

async function storeNoteVat(companyId: string, noteId: string, net: number, vat: number): Promise<{ tax_amount: number; total_amount: number }> {
  const total = round2(net + vat);
  await sql`UPDATE credit_notes SET tax_amount = ${vat}, total_amount = ${total} WHERE id = ${noteId}::UUID AND company_id = ${companyId}::UUID`;
  return { tax_amount: vat, total_amount: total };
}

/** Before approval is requested: the draft takes the bill's last cents NOW, so what is approved is what will be posted. */
export async function settleSupplierNoteVat(companyId: string, noteId: string): Promise<void> {
  const draft = await draftOnBill(companyId, noteId, true);
  if (!draft) return;
  const { vat, opening, left } = await settledNoteVat(companyId, draft.billId, draft.note, noteId, draft.lines);
  // A note the bill cannot take at all is left as it is: posting refuses it with its own sentence.
  if (vat === draft.note.vat || overBillProblem(left, { ...draft.note, vat }, opening)) return;
  await storeNoteVat(companyId, noteId, draft.note.net, vat);
}

/** Whether posting would have to move an approved draft's VAT, which it may not. */
export async function approvedNoteVatMoved(companyId: string, noteId: string): Promise<number | null> {
  if ((await describeApprovalGate(companyId, 'supplier_credit_note', noteId)).state !== 'approved') return null;
  const draft = await draftOnBill(companyId, noteId, false);
  if (!draft) return null;
  const { vat } = await settledNoteVat(companyId, draft.billId, draft.note, noteId, draft.lines);
  return vat === draft.note.vat ? null : vat;
}

const approveAgain = (vat: number) => `The bill has changed since this credit note was approved, so its VAT must now be ${formatMoney(vat)}. `
  + 'Submit it for approval again.';

/**
 * Posting: store the settled VAT, unless that would move what was approved (or what an approval rule would now judge): then
 * nothing is changed and a new approval is asked for.
 */
export async function storeSettledVat(companyId: string, noteId: string, net: number, vat: number) {
  return withSavepoint('cn_vat_cent', async () => {
    const stored = await storeNoteVat(companyId, noteId, net, vat);
    try {
      await assertApprovalCleared(companyId, 'supplier_credit_note', noteId);
    } catch (err) {
      if (err instanceof ApprovalRequiredError) err.message = approveAgain(vat);
      throw err;
    }
    return stored;
  });
}

/**
 * For a dry run: which of these supplier drafts, posted in this order, would be refused by their bill. The live run judges each
 * as it posts, after the ones before it; this counts them together the same way and writes nothing.
 */
export async function billCapacityRefusals(companyId: string, noteIds: readonly string[]): Promise<Map<string, string>> {
  const refused = new Map<string, string>();
  const lefts = new Map<string, { left: BillLeft; opening: boolean }>();
  for (const noteId of noteIds) {
    const draft = await draftOnBill(companyId, noteId, false);
    if (!draft) continue;
    let held = lefts.get(draft.billId);
    if (!held) {
      const opening = await supplierBillKind(companyId, draft.billId) === 'opening';
      held = { opening, left: await billLeftToCredit(companyId, draft.billId, null, opening) };
      lefts.set(draft.billId, held);
    }
    const note = { ...draft.note, vat: billNoteVat(held.left, draft.note, held.opening, draft.lines) };
    let problem = overBillProblem(held.left, note, held.opening);
    if (!problem && note.vat !== draft.note.vat
      && (await describeApprovalGate(companyId, 'supplier_credit_note', noteId)).state === 'approved') problem = approveAgain(note.vat);
    if (problem) { refused.set(noteId, problem); continue; }
    const onExcess = held.opening ? 0 : vatOn(Math.max(0, round2(note.net - held.left.net)), standardVatRatePctOn(note.creditDate));
    held.left = {
      ...held.left,
      net: Math.max(0, round2(held.left.net - note.net)),
      vat: Math.max(0, round2(held.left.vat - Math.max(0, note.vat - onExcess))),
      gross: Math.max(0, round2(held.left.gross - note.net - note.vat)),
    };
  }
  return refused;
}
