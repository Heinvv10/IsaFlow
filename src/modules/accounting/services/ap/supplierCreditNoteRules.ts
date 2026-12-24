/**
 * What a supplier credit note may name. A NEW note names the bill it credits or the account to credit; a bill it names must be one
 * whose VAT and currency the note can follow. Asked when a note is created and again when a draft is posted. Posted notes are
 * not touched.
 */
import { sql } from '@/lib/neon';
import { formatMoney } from '@/lib/money/formatMoney';
import { fmtDate } from '@/lib/fmtDate';
import { standardVatRatePctOn } from '@/lib/vat/standardRate';
import { withRowLockBudget } from '../core/rowLockBudget';
import { billVatType } from './supplierCreditPostingPreview';
import { round2 } from '../shared/autoAllocateStrategy';
import { lockDocumentJournalAccounts } from '../shared/documentJournalAccountsLock';
import { findJournalChainHead } from '../shared/journalChainHead';
import { lockSupplierInvoiceForUpdate, SupplierInvoiceLockTimeoutError } from './supplierInvoiceLock';
import { loadCompanyCurrency } from '../shared/documentCurrency';
import { supplierBillKind } from './supplierOpeningBill';
import { noteVatOnBill, vatOn } from './supplierCreditVatCents';

export const NEEDS_BILL_OR_ACCOUNT = 'A supplier credit note needs a bill or an account: name the bill it credits '
  + '(supplierInvoiceId, MCP supplier_invoice_id) or the account to credit (glAccountId, MCP gl_account_id).';

/** Before any write; each message is for the person raising or posting the note. */
export class SupplierCreditNoteRefusal extends Error {
  readonly code = 'SUPPLIER_CREDIT_NOTE_BILL_REFUSED';
  constructor(message: string) {
    super(message);
    this.name = 'SupplierCreditNoteRefusal';
  }
}

/** Also every bill settled in full before the move to this system: the take-on posts nothing for those. */
const NO_JOURNAL = 'This bill has no posted journal, so a supplier credit note cannot name it. If it was settled in full before you '
  + 'moved to this system, raise the credit note without naming a bill, with your own account and VAT, and when '
  + 'posting choose to keep it on the supplier\'s account (autoApply / MCP auto_apply "none"); otherwise it lowers that supplier\'s open '
  + 'bills, oldest first. If it was not settled before the move, ask your accountant.';

interface BillFacts {
  is_drc: boolean | null; gl_journal_entry_id: string | null; currency_code: string | null; currency: string | null;
  status: string; deleted_at: unknown;
}

const MIXED_VAT = 'This bill has items with different VAT types, so a credit note cannot be linked to it yet. Make one credit note '
  + 'per VAT type without choosing a bill, and pick the expense account yourself.';

/** The statuses of a bill that is in the books and may be credited. */
export const CREDITABLE_BILL_STATUSES = ['approved', 'partially_paid', 'paid'];

/** Whether the bill's journal is in the ledger: posted, and not reversed (or reversed and put back). */
export async function billJournalStands(companyId: string, journalId: string): Promise<boolean> {
  const head = await findJournalChainHead(companyId, journalId);
  return head?.kind === 'head' && head.standing;
}

/** Why the bill cannot be credited, or null. A bill that is not this company's is the link check's to answer. */
async function billProblem(companyId: string, billId: string): Promise<string | null> {
  const [bill] = (await sql`
    SELECT is_drc, gl_journal_entry_id, currency_code, currency, status, deleted_at
    FROM supplier_invoices WHERE id = ${billId}::UUID AND company_id = ${companyId}::UUID
  `) as BillFacts[];
  if (!bill) return null;
  if (bill.deleted_at) return 'This bill was deleted, so it cannot be credited.';
  if (!CREDITABLE_BILL_STATUSES.includes(bill.status)) {
    return `This bill is ${bill.status.replace(/_/g, ' ')}, and only an approved, part-paid or paid bill can be credited.`;
  }
  if (await billVatType(companyId, billId) === '') return MIXED_VAT;
  if (bill.is_drc === true) return 'This is a reverse-charge bill, and a supplier credit note cannot be raised against it yet.';
  const { functionalCurrency } = await loadCompanyCurrency(companyId);
  const foreign = [bill.currency_code, bill.currency]
    .map((code) => code?.trim().toUpperCase() ?? '')
    .find((code) => code !== '' && code !== functionalCurrency);
  if (foreign) return `This bill is in ${foreign}, and a supplier credit note cannot be raised in that currency yet.`;
  if (!bill.gl_journal_entry_id) return NO_JOURNAL;
  if (!await billJournalStands(companyId, bill.gl_journal_entry_id)) return 'This bill\'s journal is reversed or not posted, so it cannot be credited.';
  if (await supplierBillKind(companyId, billId) === 'unclear') return 'A credit on this bill\'s own lines would land on an equity account.';
  return null;
}

/** What a note being created gives, or the draft being posted (read here). */
export type CreditNoteGiven =
  | { glAccountId: string | null; vatGiven: boolean; mirror: boolean }
  | { noteId: string };

export const OPENING_NEEDS_ACCOUNT = 'This bill came in as an opening balance, so it has no lines to take an account from: '
  + 'name the account to credit (glAccountId, MCP gl_account_id).';
export const OPENING_NEEDS_VAT = 'This bill came in as an opening balance, so its VAT is not known: give the VAT on the '
  + 'supplier\'s credit note (MCP tax_amount or tax_rate; 0 if the VAT on this bill was never claimed).';

const OPENING_NOT_EQUITY = 'This bill came in as an opening balance: the credit cannot go to an equity account. Name another account.';

async function openingProblem(companyId: string, billId: string, given: CreditNoteGiven): Promise<string | null> {
  const kind = await supplierBillKind(companyId, billId);
  if (kind !== 'opening') return null;
  let facts: { glAccountId: string | null; vatGiven: boolean; mirror: boolean };
  if ('noteId' in given) {
    const [note] = (await sql`
      SELECT gl_account_id, vat_basis FROM credit_notes WHERE id = ${given.noteId}::UUID AND company_id = ${companyId}::UUID
    `) as { gl_account_id: string | null; vat_basis: string | null }[];
    // A draft's VAT is the figure it was saved and reviewed with.
    facts = { glAccountId: note?.gl_account_id ?? null, vatGiven: true, mirror: (note?.vat_basis ?? 'rate') !== 'rate' };
  } else facts = given;
  if (facts.mirror) return 'This bill came in as an opening balance, so there is no posted VAT for mirror_bill to follow.';
  if (!facts.glAccountId) return OPENING_NEEDS_ACCOUNT;
  const [account] = (await sql`
    SELECT account_type FROM gl_accounts WHERE id = ${facts.glAccountId}::UUID AND company_id = ${companyId}::UUID
  `) as { account_type: string }[];
  if (account?.account_type === 'equity') return OPENING_NOT_EQUITY;
  return facts.vatGiven ? null : OPENING_NEEDS_VAT;
}

/** The refusal as a sentence, for a caller that answers from a read; null when the bill can be credited. */
export async function billCreditRefusal(companyId: string, billId: string, given?: CreditNoteGiven): Promise<string | null> {
  const problem = await billProblem(companyId, billId) ?? (given ? await openingProblem(companyId, billId, given) : null);
  if (!problem) return null;
  if ([OPENING_NEEDS_ACCOUNT, OPENING_NEEDS_VAT, OPENING_NOT_EQUITY, NO_JOURNAL, MIXED_VAT].includes(problem)) {
    return given && 'noteId' in given ? `${problem} Cancel this draft and raise it again.` : problem;
  }
  return `${problem} ${given && 'noteId' in given ? 'Cancel this draft and ask your accountant.' : 'Ask your accountant.'}`;
}

export async function assertBillCanBeCredited(companyId: string, billId: string, given: CreditNoteGiven): Promise<void> {
  const refusal = await billCreditRefusal(companyId, billId, given);
  if (refusal) throw new SupplierCreditNoteRefusal(refusal);
}

export interface BillLeft {
  net: number; vat: number;
  /** The bill's total less the posted notes' totals, and whether the bill's own header carries VAT: an opening balance is judged on these. */
  gross: number; headerVat: boolean; billDate: Date | string;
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
           si.total_amount AS bill_total, si.invoice_date, cn.subtotal, cn.tax_amount, cn.credit_date, x.excess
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
  };
}

export interface NoteFigures { net: number; vat: number; hasAccount: boolean; creditDate: string }

/**
 * An opening balance's note goes wholly to the chosen account, so what is judged is its VAT. A header with VAT is the cap; a
 * header without says nothing, and the VAT may be at most the standard-rate share of the note (at the bill's date's rate). Above
 * the bill's total less posted notes, VAT only as the share of that excess, with an account.
 */
function openingProblemWithFigures(left: BillLeft, note: NoteFigures): string | null {
  const vatPct = standardVatRatePctOn(left.billDate);
  const share = (gross: number) => Math.round(Math.round(gross * 100) * vatPct / (100 + vatPct)) / 100;
  const gross = round2(note.net + note.vat);
  const excess = Math.max(0, round2(gross - left.gross));
  if (excess > 0 && !note.hasAccount) return `This bill can still take ${formatMoney(left.gross)}. Choose an account for the rest, or lower the amount.`;
  // One cent: a note priced line by line can round above the share of its total.
  const most = left.headerVat ? round2(left.vat + share(excess)) : round2(share(gross) + 0.01);
  if (round2(note.vat) <= most) return null;
  return `This credit can carry at most ${formatMoney(left.headerVat ? most : share(gross))} VAT on this bill. Lower the VAT on this credit note.`;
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

/** `lines`: how many rounded lines the note's VAT is made of; 0 for a VAT figure that must stay as it is. */
export async function assertWithinBill(
  companyId: string, billId: string, note: NoteFigures, noteId: string | null = null, lines = 1,
): Promise<number> {
  const opening = await supplierBillKind(companyId, billId) === 'opening';
  const left = await billLeftToCredit(companyId, billId, noteId, opening);
  const vat = opening ? note.vat : noteVatOnBill(left, note, lines);
  const problem = overBillProblem(left, { ...note, vat }, opening);
  if (problem) throw new SupplierCreditNoteRefusal(noteId ? `${problem} Cancel this draft and raise it again.` : problem);
  return vat;
}

/**
 * The bill's journal and the reversals on it, held as a reversal would hold the one it reverses: a direct GL reversal that is
 * under way finishes first and is then seen, and a later one waits for this posting.
 */
async function lockBillJournalChain(companyId: string, billId: string): Promise<void> {
  await withRowLockBudget(async () => {
    const [bill] = (await sql`
      SELECT gl_journal_entry_id AS id FROM supplier_invoices WHERE id = ${billId}::UUID AND company_id = ${companyId}::UUID
    `) as { id: string | null }[];
    let head = bill?.id ? String(bill.id) : null;
    while (head) {
      await sql`SELECT id FROM gl_journal_entries WHERE id = ${head}::UUID AND company_id = ${companyId}::UUID FOR NO KEY UPDATE`;
      const [next] = (await sql`
        SELECT id FROM gl_journal_entries WHERE reversal_of_id = ${head}::UUID AND company_id = ${companyId}::UUID AND status = 'posted'
      `) as { id: string }[];
      head = next ? String(next.id) : null;
    }
  }, () => new SupplierInvoiceLockTimeoutError(billId));
}

/**
 * Posting: hold the bill to the end of the transaction, then judge it. The lock order is the bill cancellation's (its journal's
 * accounts, then the bill row), so a cancel or a payment either finishes first and is seen here, or waits for this posting.
 */
export async function holdBillForSupplierNote(
  companyId: string, billId: string, note: NoteFigures & { id: string; lines: number },
): Promise<{ tax_amount?: number; total_amount?: number }> {
  await lockDocumentJournalAccounts(companyId, 'supplier_invoices', billId);
  await lockSupplierInvoiceForUpdate(companyId, billId);
  await lockBillJournalChain(companyId, billId);
  await assertBillCanBeCredited(companyId, billId, { noteId: note.id });
  const vat = await assertWithinBill(companyId, billId, note, note.id, note.lines);
  if (vat === note.vat) return {};
  // A cent of rounding: the draft takes what the bill has left, stored before anything reads its total.
  const total = round2(note.net + vat);
  await sql`UPDATE credit_notes SET tax_amount = ${vat}, total_amount = ${total} WHERE id = ${note.id}::UUID AND company_id = ${companyId}::UUID`;
  return { tax_amount: vat, total_amount: total };
}

/**
 * For a dry run: which of these supplier drafts, posted in this order, would no longer fit their bill. The live run judges each
 * as it posts, after the ones before it; this counts them together the same way and writes nothing.
 */
export async function billCapacityRefusals(companyId: string, noteIds: readonly string[]): Promise<Map<string, string>> {
  const refused = new Map<string, string>();
  const lefts = new Map<string, { left: BillLeft; opening: boolean }>();
  for (const noteId of noteIds) {
    const [n] = (await sql`
      SELECT supplier_invoice_id, subtotal, tax_amount, gl_account_id, credit_date, vat_basis FROM credit_notes
      WHERE id = ${noteId}::UUID AND company_id = ${companyId}::UUID AND type = 'supplier' AND supplier_invoice_id IS NOT NULL
    `) as Record<string, unknown>[];
    if (!n) continue;
    const billId = String(n.supplier_invoice_id);
    let held = lefts.get(billId);
    if (!held) {
      const opening = await supplierBillKind(companyId, billId) === 'opening';
      held = { opening, left: await billLeftToCredit(companyId, billId, null, opening) };
      lefts.set(billId, held);
    }
    const creditDate = n.credit_date as Date | string;
    const note = { net: Number(n.subtotal), vat: Number(n.tax_amount ?? 0), hasAccount: !!n.gl_account_id,
      creditDate: creditDate instanceof Date ? fmtDate(creditDate)! : String(creditDate).slice(0, 10) };
    if (!held.opening && (n.vat_basis ?? 'rate') === 'rate') note.vat = noteVatOnBill(held.left, note, 1);
    const problem = overBillProblem(held.left, note, held.opening);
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
