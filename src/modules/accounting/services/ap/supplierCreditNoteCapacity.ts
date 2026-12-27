/** What of a bill is still to credit, and what a supplier credit note takes of it. */
import { sql, withSavepoint } from '@/lib/neon';
import { formatMoney } from '@/lib/money/formatMoney';
import { fmtDate } from '@/lib/fmtDate';
import { standardVatRatePctOn } from '@/lib/vat/standardRate';
import { lockCreditNoteForUpdate } from '../ar/creditNoteLock';
import { assertApprovalCleared, ApprovalRequiredError, describeApprovalGate } from '../gl/approvalGate';
import { findJournalChainHead } from '../shared/journalChainHead';
import { round2 } from '../shared/autoAllocateStrategy';
import { SupplierCreditNoteRefusal } from './supplierCreditNoteRefusal';
import { supplierBillKind } from './supplierOpeningBill';
import { noteVatOnBill } from './supplierCreditVatCents';

export interface BillLeft {
  net: number; vat: number;
  /** The bill's total less the posted notes' totals, and whether the bill's own header carries VAT: an opening balance is judged on these. */
  gross: number; headerVat: boolean; billDate: Date | string;
  /** The bill's own lines of some value: each was rounded on its own. */
  lines?: number;
  /** For the refusal: the bill's own number, and the posted notes that already name it. */
  billNumber?: string;
  credited?: { total: number; numbers: string[] };
  /** Of those, the notes whose journal was reversed on its own: they still count until they are cancelled. */
  reversed?: string[];
}

/**
 * What of the bill is still to credit: its own figures less every posted supplier note that names it, each counted whole. The
 * notes naming a bill never together exceed its total, paid or not; what a supplier credits beyond that names no bill.
 */
export async function billLeftToCredit(companyId: string, billId: string, exceptNoteId: string | null = null): Promise<BillLeft> {
  const rows = (await sql`
    -- A bill brought in with a total only (no subtotal) is taken as its total less its VAT.
    SELECT COALESCE(NULLIF(si.subtotal, 0), si.total_amount - COALESCE(si.tax_amount, 0)) AS bill_net, si.tax_amount AS bill_vat,
           si.total_amount AS bill_total, si.invoice_date, si.invoice_number AS bill_number,
           (SELECT COUNT(*) FROM supplier_invoice_items i WHERE i.supplier_invoice_id = si.id AND i.line_total <> 0) AS bill_lines,
           cn.credit_note_number, cn.subtotal, cn.tax_amount, cn.total_amount, cn.credit_date, cn.gl_journal_entry_id AS journal, je.reversed_at
    FROM supplier_invoices si
    LEFT JOIN credit_notes cn ON cn.supplier_invoice_id = si.id AND cn.company_id = si.company_id AND cn.type = 'supplier'
      AND cn.status NOT IN ('draft', 'cancelled') AND cn.id IS DISTINCT FROM ${exceptNoteId}::UUID
    LEFT JOIN gl_journal_entries je ON je.id = cn.gl_journal_entry_id AND je.company_id = cn.company_id
    WHERE si.id = ${billId}::UUID AND si.company_id = ${companyId}::UUID
    ORDER BY cn.credit_note_number
  `) as Record<string, unknown>[];
  const bill = rows[0];
  let net = Number(bill?.bill_net ?? 0);
  let vat = Number(bill?.bill_vat ?? 0);
  let gross = Number(bill?.bill_total ?? 0);
  const credited = { total: 0, numbers: [] as string[] };
  const reversed: string[] = [];
  for (const note of rows) {
    if (!note.credit_date) continue; // no posted note against the bill
    net -= Number(note.subtotal);
    vat -= Number(note.tax_amount ?? 0);
    gross -= Number(note.total_amount);
    credited.total = round2(credited.total + Number(note.total_amount));
    credited.numbers.push(String(note.credit_note_number));
    // A reversal that was itself reversed put the journal back: nothing to cancel then.
    if (note.reversed_at) {
      const head = await findJournalChainHead(companyId, String(note.journal));
      if (!(head?.kind === 'head' && head.standing)) reversed.push(String(note.credit_note_number));
    }
  }
  return {
    net: Math.max(0, round2(net)), vat: Math.max(0, round2(vat)), gross: Math.max(0, round2(gross)),
    headerVat: Number(bill?.bill_vat ?? 0) > 0, billDate: (bill?.invoice_date ?? new Date()) as Date | string,
    lines: Number(bill?.bill_lines ?? 0), billNumber: bill?.bill_number ? String(bill.bill_number) : undefined, credited, reversed,
  };
}

export interface NoteFigures { net: number; vat: number; creditDate: string }

/** An opening balance's VAT share of a gross figure, in rands, at the bill's date's rate. */
function openingShare(left: BillLeft, gross: number): number {
  const vatPct = standardVatRatePctOn(left.billDate);
  return Math.round(Math.round(gross * 100) * vatPct / (100 + vatPct)) / 100;
}

const WAY_OUT = 'If the supplier really credited more, record the rest as a note without a bill.';

/** What the bill has had and can still take, for a refusal. */
function stillTakes(left: BillLeft, figures: string): string {
  const bill = left.billNumber ? `Bill ${left.billNumber}` : 'This bill';
  const cancel = (left.reversed ?? []).map((n) => ` The journal of ${n} was reversed: cancel that note to free its amount.`).join('');
  return left.credited?.numbers.length
    ? `${bill} already has ${formatMoney(left.credited.total)} credited (${left.credited.numbers.join(', ')}). It can still take ${figures}.${cancel}`
    : `${bill} can still take ${figures}.`;
}

/**
 * An opening balance's bill says nothing about VAT when its header carries none: the VAT may then be at most the standard-rate
 * share of the note. Its total is the cap all the same.
 */
function openingProblemWithFigures(left: BillLeft, note: NoteFigures): string | null {
  const gross = round2(note.net + note.vat);
  if (gross > left.gross || (left.headerVat && note.net > left.net)) {
    const figures = left.headerVat ? `${formatMoney(left.net)} excluding VAT and ${formatMoney(left.vat)} VAT` : formatMoney(left.gross);
    return `${stillTakes(left, figures)} Lower the amount. ${WAY_OUT}`;
  }
  // One cent: a note priced line by line can round above the share of its total.
  const most = left.headerVat ? left.vat : round2(openingShare(left, gross) + 0.01);
  if (round2(note.vat) <= most) return null;
  return `This credit can carry at most ${formatMoney(left.headerVat ? most : openingShare(left, gross))} VAT on this bill. Lower the VAT on this credit note.`;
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

/** Why the note is for more than this bill can still take, in net, VAT or gross, or null. */
export function overBillProblem(left: BillLeft, note: NoteFigures, openingBalance = false): string | null {
  if (openingBalance) return openingProblemWithFigures(left, note);
  const can = stillTakes(left, `${formatMoney(left.net)} excluding VAT and ${formatMoney(left.vat)} VAT`);
  const tooMuch = `${can} Lower the amount. ${WAY_OUT}`;
  if (round2(note.net) > left.net) return tooMuch;
  if (round2(note.vat) > left.vat) return `${can} Lower the VAT on this credit note. ${WAY_OUT}`;
  return round2(note.net + note.vat) > left.gross ? tooMuch : null;
}

/** What the note takes of the bill as it stands now. */
export async function settledNoteVat(
  companyId: string, billId: string, note: NoteFigures, noteId: string | null, lines: number,
): Promise<{ vat: number; opening: boolean; left: BillLeft }> {
  const opening = await supplierBillKind(companyId, billId) === 'opening';
  const left = await billLeftToCredit(companyId, billId, noteId);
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
async function draftOnBill(companyId: string, noteId: string) {
  const [n] = (await sql`SELECT supplier_invoice_id, credit_note_number, subtotal, tax_amount, credit_date, vat_basis FROM credit_notes
    WHERE id = ${noteId}::UUID AND company_id = ${companyId}::UUID AND type = 'supplier' AND status = 'draft'`) as Record<string, unknown>[];
  if (!n?.supplier_invoice_id) return null;
  const creditDate = n.credit_date as Date | string;
  return {
    billId: String(n.supplier_invoice_id),
    number: String(n.credit_note_number),
    lines: (n.vat_basis ?? 'rate') === 'rate' ? 1 : 0,
    note: { net: Number(n.subtotal), vat: Number(n.tax_amount ?? 0), creditDate: creditDate instanceof Date ? fmtDate(creditDate)! : String(creditDate).slice(0, 10) } satisfies NoteFigures,
  };
}

async function storeNoteVat(companyId: string, noteId: string, net: number, vat: number): Promise<{ tax_amount: number; total_amount: number }> {
  const total = round2(net + vat);
  await sql`UPDATE credit_notes SET tax_amount = ${vat}, total_amount = ${total} WHERE id = ${noteId}::UUID AND company_id = ${companyId}::UUID`;
  return { tax_amount: vat, total_amount: total };
}

/** Before approval is requested: the draft takes the bill's last cents NOW, so what is approved is what will be posted. */
export async function settleSupplierNoteVat(companyId: string, noteId: string): Promise<void> {
  // The row is held first, under the note lock's own wait budget; the figures are then read under it.
  await lockCreditNoteForUpdate(companyId, noteId);
  const draft = await draftOnBill(companyId, noteId);
  if (!draft) return;
  const { vat, opening, left } = await settledNoteVat(companyId, draft.billId, draft.note, noteId, draft.lines);
  // A note the bill cannot take at all is left as it is: posting refuses it with its own sentence.
  if (vat === draft.note.vat || overBillProblem(left, { ...draft.note, vat }, opening)) return;
  await storeNoteVat(companyId, noteId, draft.note.net, vat);
}

/** Whether posting would have to move an approved draft's VAT, which it may not. */
export async function approvedNoteVatMoved(companyId: string, noteId: string): Promise<number | null> {
  if ((await describeApprovalGate(companyId, 'supplier_credit_note', noteId)).state !== 'approved') return null;
  const draft = await draftOnBill(companyId, noteId);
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
    const draft = await draftOnBill(companyId, noteId);
    if (!draft) continue;
    let held = lefts.get(draft.billId);
    if (!held) {
      const opening = await supplierBillKind(companyId, draft.billId) === 'opening';
      held = { opening, left: await billLeftToCredit(companyId, draft.billId) };
      lefts.set(draft.billId, held);
    }
    const note = { ...draft.note, vat: billNoteVat(held.left, draft.note, held.opening, draft.lines) };
    let problem = overBillProblem(held.left, note, held.opening);
    if (!problem && note.vat !== draft.note.vat
      && (await describeApprovalGate(companyId, 'supplier_credit_note', noteId)).state === 'approved') problem = approveAgain(note.vat);
    if (problem) { refused.set(noteId, problem); continue; }
    const taken = round2(note.net + note.vat);
    held.left = {
      ...held.left,
      net: Math.max(0, round2(held.left.net - note.net)),
      vat: Math.max(0, round2(held.left.vat - note.vat)),
      gross: Math.max(0, round2(held.left.gross - taken)),
      credited: { total: round2((held.left.credited?.total ?? 0) + taken), numbers: [...(held.left.credited?.numbers ?? []), draft.number] },
    };
  }
  return refused;
}
