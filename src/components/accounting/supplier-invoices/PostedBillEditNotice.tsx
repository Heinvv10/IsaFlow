/**
 * #1659: a posted bill has no Edit. This says why and what corrects it, with a link to where an additional
 * bill is entered. The wording is the REST 400's and the MCP refusal's (postedBillEditMessage).
 */
import Link from 'next/link';
import { Info } from 'lucide-react';
import { useCompany } from '@/contexts/CompanyContext';
import {
  POSTED_BILL_CORRECTIONS, POSTED_BILL_CORRECTIONS_END, POSTED_BILL_CORRECTIONS_LEAD,
  postedBillCorrections, postedBillEditHeadline, type PostedBillCorrection,
} from '@/modules/accounting/services/ap/postedBillEditMessage';

/** Where a correction is entered. What is the accountant's has no link. */
const WHERE: Partial<Record<PostedBillCorrection, { href: string; label: string }>> = {
  tooLow: { href: '/accounting/supplier-invoices/new', label: 'New supplier invoice' },
};

export function PostedBillEditNotice({ invoiceNumber, status, amountPaid, noAdditionalBill }: {
  invoiceNumber: string; status: string; amountPaid: number; noAdditionalBill?: boolean;
}) {
  const { companyRole } = useCompany();
  const corrections = postedBillCorrections(status, noAdditionalBill);
  if (corrections.length === 0) return null;
  return (
    <div role="note" aria-label="Why this invoice cannot be edited" data-testid="posted-bill-edit-notice"
      className="rounded-lg border border-[var(--ff-border-light)] bg-[var(--ff-bg-secondary)] p-4 text-sm">
      <div className="flex items-start gap-2">
        <Info className="h-4 w-4 mt-0.5 shrink-0 text-teal-500" aria-hidden="true" />
        <div className="space-y-1">
          <p className="text-[var(--ff-text-primary)]">
            {postedBillEditHeadline({ invoiceNumber, status, amountPaid })} {POSTED_BILL_CORRECTIONS_LEAD}
          </p>
          <ul className="list-disc pl-5 space-y-0.5 text-[var(--ff-text-secondary)]">
            {corrections.map((c) => {
              const where = companyRole === 'viewer' ? undefined : WHERE[c];
              const text = POSTED_BILL_CORRECTIONS[c].text;
              return (
                <li key={c}>
                  {text.charAt(0).toUpperCase() + text.slice(1)}
                  {where && <> (<Link href={where.href} className="text-teal-600 hover:text-teal-700 underline">{where.label}</Link>)</>}
                </li>
              );
            })}
          </ul>
          {corrections.includes('tooLow') && <p className="text-[var(--ff-text-secondary)]">{POSTED_BILL_CORRECTIONS_END}</p>}
        </div>
      </div>
    </div>
  );
}
