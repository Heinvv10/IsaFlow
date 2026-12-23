/**
 * Why a bill past draft cannot be edited, and what corrects it instead (#1659).
 *
 * No writer edits a posted bill: the detail PUT edits draft and pending-approval bills only, MCP
 * update_supplier_invoice drafts only. Only corrections that land where they are meant to are named: an additional
 * bill (too low) and a correcting journal (account or cost centre). A supplier credit note is NOT named: the page
 * that enters one cannot choose this bill or an account. Cancel-and-re-enter is not named either: several states
 * refuse the cancel after the payments have been taken off.
 * The REST 400, the MCP refusal and the detail page's notice all say it from here, so they cannot drift.
 * `amountPaid` is the bill's `amount_paid`: payments AND applied credit notes. Pure (no database): the page
 * imports it too.
 */
import { formatMoney } from '@/lib/money/formatMoney';

export interface PostedBillEditFacts {
  invoiceNumber: string;
  status: string;
  amountPaid: number;
  /** A reverse-charge or foreign-currency bill (`postedBillAdditionalBill`). */
  noAdditionalBill?: boolean;
}

export type PostedBillCorrection = 'tooHigh' | 'tooLow' | 'wrongTotal' | 'wrongCoding';

/** What each correction says, and the MCP tool that starts it. */
export const POSTED_BILL_CORRECTIONS: Record<PostedBillCorrection, { text: string; tool?: string }> = {
  tooHigh: { text: 'if the bill is too high, ask your accountant' },
  tooLow: { text: 'if it is too low, an additional bill for the difference, under its own invoice number', tool: 'create_supplier_invoice' },
  wrongTotal: { text: 'if the total is wrong, ask your accountant' },
  wrongCoding: { text: 'if the total is right but the account or cost centre is wrong, a correcting journal by your accountant, not on the supplier control account' },
};

export const POSTED_BILL_CORRECTIONS_LEAD = 'The bill and its payments stay as they are. To correct it:';
export const POSTED_BILL_CORRECTIONS_END = 'An additional bill takes effect once it is approved.';

const POSTED = new Set(['approved', 'partially_paid', 'paid']);

/** The corrections for a posted bill: none for a cancelled (or other unposted) one. */
export function postedBillCorrections(status: string, noAdditionalBill = false): PostedBillCorrection[] {
  if (!POSTED.has(status)) return [];
  return noAdditionalBill ? ['wrongTotal', 'wrongCoding'] : ['tooHigh', 'tooLow', 'wrongCoding'];
}

/** "Supplier invoice INV-1 is partially paid with R 500.00 paid, so it cannot be edited." */
export function postedBillEditHeadline(facts: PostedBillEditFacts): string {
  const paid = POSTED.has(facts.status) ? ` with ${formatMoney(facts.amountPaid)} paid` : '';
  return `Supplier invoice ${facts.invoiceNumber} is ${facts.status.replace(/_/g, ' ')}${paid}, so it cannot be edited.`;
}

/** The headline and the corrections; `tools` names the MCP tool where one starts the correction. */
export function postedBillEditRefusal(facts: PostedBillEditFacts, opts: { tools?: boolean } = {}): string {
  const corrections = postedBillCorrections(facts.status, facts.noAdditionalBill);
  const list = corrections.map((c) => {
    const { text, tool } = POSTED_BILL_CORRECTIONS[c];
    return opts.tools && tool ? `${text} (${tool})` : text;
  });
  // Only the tool is limited to drafts: the bill's page edits one that awaits approval.
  if (opts.tools && facts.status === 'pending_approval') return `${postedBillEditHeadline(facts).replace(', so it cannot be edited.', ', so this tool cannot edit it.')} It can be edited on its page.`;
  if (list.length === 0) return postedBillEditHeadline(facts);
  return `${postedBillEditHeadline(facts)} ${POSTED_BILL_CORRECTIONS_LEAD} ${list.join('; ')}.`
    + (corrections.includes('tooLow') ? ` ${POSTED_BILL_CORRECTIONS_END}` : '');
}
