/**
 * #1659: a posted bill has no Edit. This says why, and the steps that change it, with a link to where
 * each step is done. The wording is the REST 400's and the MCP refusal's (postedBillEditMessage).
 */
import Link from 'next/link';
import { Info } from 'lucide-react';
import {
  POSTED_BILL_EDIT_STEPS, postedBillEditHeadline, postedBillEditSteps, type PostedBillEditStep,
} from '@/modules/accounting/services/ap/postedBillEditMessage';

/** The statuses the notice shows on: posted, and not cancelled (a cancelled bill is just re-entered). */
const POSTED = new Set(['approved', 'partially_paid', 'paid']);

/** Where each step is done. Cancel is this page's own Cancel Invoice action, so it has no link. */
const WHERE: Record<PostedBillEditStep, { href?: string; label: string }> = {
  unapply: { href: '/accounting/supplier-payments', label: 'Supplier payments: open the payment, then Unapply' },
  cancel: { label: 'More > Cancel Invoice on this page' },
  reenter: { href: '/accounting/supplier-invoices/new', label: 'New supplier invoice' },
  reapply: { href: '/accounting/supplier-allocations', label: 'Allocate payments' },
};

export function PostedBillEditNotice({ invoiceNumber, status, amountPaid }: {
  invoiceNumber: string; status: string; amountPaid: number;
}) {
  if (!POSTED.has(status)) return null;
  const facts = { invoiceNumber, status, amountPaid };
  const steps = postedBillEditSteps(facts);
  return (
    <div role="note" aria-label="Why this invoice cannot be edited" data-testid="posted-bill-edit-notice"
      className="rounded-lg border border-[var(--ff-border-light)] bg-[var(--ff-bg-secondary)] p-4 text-sm">
      <div className="flex items-start gap-2">
        <Info className="h-4 w-4 mt-0.5 shrink-0 text-teal-500" aria-hidden="true" />
        <div className="space-y-1">
          <p className="text-[var(--ff-text-primary)]">{postedBillEditHeadline(facts)} To change it:</p>
          <ol className="list-decimal pl-5 space-y-0.5 text-[var(--ff-text-secondary)]">
            {steps.map((s) => {
              const where = WHERE[s];
              const text = POSTED_BILL_EDIT_STEPS[s].text;
              return (
                <li key={s}>
                  {text.charAt(0).toUpperCase() + text.slice(1)}{' '}
                  {where.href
                    ? <>(<Link href={where.href} className="text-teal-600 hover:text-teal-700 underline">{where.label}</Link>)</>
                    : <span className="text-[var(--ff-text-tertiary)]">({where.label}{steps.includes('unapply') ? ', once nothing is applied to it' : ''})</span>}
                </li>
              );
            })}
          </ol>
        </div>
      </div>
    </div>
  );
}
