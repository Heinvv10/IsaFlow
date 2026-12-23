/**
 * Why a bill past draft cannot be edited, and the steps that change it instead (#1659).
 *
 * No writer edits a posted bill: the detail PUT edits draft and pending-approval bills only, MCP
 * update_supplier_invoice drafts only, and a bill takes a payment only once approved. Cancel refuses a
 * bill with anything applied to it, so changing a paid bill is: unapply, cancel, re-enter, re-apply.
 * The REST 400, the MCP refusal and the detail page's notice all say it from here, so they cannot drift.
 * `amountPaid` is the bill's `amount_paid`: payments AND applied credit notes, which is why the unapply
 * and re-apply steps name both. Pure (no database): the page imports it too.
 */
import { formatMoney } from '@/lib/money/formatMoney';

export interface PostedBillEditFacts {
  invoiceNumber: string;
  status: string;
  amountPaid: number;
}

export type PostedBillEditStep = 'unapply' | 'cancel' | 'reenter' | 'reapply';

/** What each step says, and the MCP tools that do it. */
export const POSTED_BILL_EDIT_STEPS: Record<PostedBillEditStep, { text: string; tools: string }> = {
  unapply: { text: 'unapply the payments and credit notes applied to it', tools: 'unapply_supplier_payment, unapply_credit_note' },
  cancel: { text: 'cancel the bill', tools: 'cancel_supplier_invoice' },
  reenter: { text: 're-enter it as a new bill with the corrected figures', tools: 'create_supplier_invoice' },
  reapply: { text: 'apply the payments and credit notes to the new bill', tools: 'apply_payment_to_supplier_invoice, apply_credit_note' },
};

/** Below a cent nothing is applied (the column is NUMERIC(15,2)). */
const NOTHING_APPLIED = 0.005;

/** The steps, in order: a cancelled bill is only re-entered; a bill with nothing applied skips unapply and re-apply. */
export function postedBillEditSteps(facts: Pick<PostedBillEditFacts, 'status' | 'amountPaid'>): PostedBillEditStep[] {
  if (facts.status === 'cancelled') return ['reenter'];
  return facts.amountPaid > NOTHING_APPLIED ? ['unapply', 'cancel', 'reenter', 'reapply'] : ['cancel', 'reenter'];
}

/** "Supplier invoice INV-1 is partially paid with R 500.00 paid, so it cannot be edited." */
export function postedBillEditHeadline(facts: PostedBillEditFacts): string {
  return `Supplier invoice ${facts.invoiceNumber} is ${facts.status.replace(/_/g, ' ')} with ${formatMoney(facts.amountPaid)} paid, `
    + 'so it cannot be edited.';
}

/** The headline and the numbered steps; `tools` names the MCP tool for each step. */
export function postedBillEditRefusal(facts: PostedBillEditFacts, opts: { tools?: boolean } = {}): string {
  const steps = postedBillEditSteps(facts).map((s, i) => {
    const step = POSTED_BILL_EDIT_STEPS[s];
    return `${i + 1}) ${step.text}${opts.tools ? ` (${step.tools})` : ''}`;
  });
  return `${postedBillEditHeadline(facts)} To change it: ${steps.join(', ')}.`;
}
