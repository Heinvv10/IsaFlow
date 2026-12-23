/**
 * Sage-style bank transaction table with inline allocation
 * Type selector: Account / Supplier / Customer — Selection dropdown changes accordingly
 * VAT selector: No VAT / Standard 15% / Zero-Rated / Exempt
 * Notes: inline-editable per row, saved on blur
 */

import { useState, useRef, useEffect, useMemo } from 'react';
import { useBankTxKeyboardNav } from '@/components/accounting/useBankTxKeyboardNav';
import { isPendingFeedRow } from './bank-transactions/pendingFeedRow';
import type { BankTxTableProps } from './bankTx/bankTxTypes';
import { BankTxRow } from './bankTx/BankTxRow';
import { rowLabels } from './bankTx/bankTxRowLabel';

export { VAT_OPTIONS } from './bankTx/bankTxTypes';
export type { AllocType, VatCode, BankTx, SelectOption, RowSelection } from './bankTx/bankTxTypes';

export function BankTxTable(props: BankTxTableProps) {
  const {
    transactions, showCC, showBU, compact,
    rowSelections, allSelected, tab,
    onSelectAll,
    onAccept, onExclude, onSplit,
  } = props;
  const { containerProps, getRowProps } = useBankTxKeyboardNav({
    transactions, rowSelections, onAccept, onExclude, onSplit,
  });
  const kbdEnabled = tab === 'new';
  // Select-all is meaningless when every visible row is pending at the bank —
  // there is nothing actionable to select.
  const allRowsPending = transactions.length > 0 && transactions.every(isPendingFeedRow);
  const [openSel, setOpenSel] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const labels = useMemo(() => rowLabels(transactions), [transactions]);

  // Close dropdown when clicking outside it (data-attribute approach for multi-row support)
  useEffect(() => {
    if (!openSel) return;
    const h = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest('[data-bank-dropdown]') || target.closest('[data-bank-toggle]')) return;
      setOpenSel(null);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [openSel]);

  const TH = 'py-2 px-2 font-medium text-left';
  const FULL_ONLY = compact ? 'lg:hidden' : '';

  return (
    <div className="overflow-x-auto" ref={ref}>
      <div
        {...(kbdEnabled ? containerProps : {})}
        tabIndex={kbdEnabled ? 0 : undefined}
        role={kbdEnabled ? 'group' : undefined}
        aria-label={kbdEnabled ? 'Bank transactions — use arrow keys to navigate, Enter to accept, E edit, X exclude, S split' : undefined}
        className="outline-none"
      >
        {/* Tighter cell padding on laptop widths, so the description keeps room beside the CC1 / CC2 / BU columns (#1658). */}
        <table data-testid="bank-tx-table" className="table-cards w-full text-sm lg:max-2xl:[&_td]:px-1 lg:max-2xl:[&_th]:px-1">
          <thead>
            <tr className="border-b border-[var(--ff-border-light)] text-[var(--ff-text-tertiary)] text-xs">
              <th className="py-2 px-2 w-8">
                <input type="checkbox" checked={allSelected} disabled={allRowsPending} onChange={onSelectAll} className="accent-teal-500"
                  aria-label="Select all transactions on this page" />
              </th>
              <th className={`${TH} w-24`}>Date</th>
              {/* The description takes whatever width the other columns leave (#1658). The floor stays low: at 1280 a higher one
                  pushes the Actions column off screen. */}
              <th className={`${TH} lg:w-full lg:min-w-[7rem]`}>Description</th>
              {/* Compact keeps Notes, as narrow as its heading: each cell is an icon button. */}
              <th className={`${TH} w-24 ${compact ? 'lg:w-8' : 'lg:min-w-[3.5rem]'}`}>Notes</th>
              <th className={`${TH} w-24`}>Type</th>
              <th className={`${TH} w-52 lg:min-w-[9rem]`}>Selection</th>
              {/* Always rendered. Deriving its presence from the loaded rows made the
                  column appear and vanish between pages depending on which rows
                  happened to be rule-allocated. */}
              <th className={`${TH} w-20 lg:min-w-[3.5rem] ${FULL_ONLY}`}>Rule</th>
              <th className={`${TH} w-24`}>VAT</th>
              {showCC && <th className={`${TH} w-24`}>CC1</th>}
              {showCC && <th className={`${TH} w-24`}>CC2</th>}
              {showBU && <th className={`${TH} w-24`}>BU</th>}
              <th className="py-2 px-2 font-medium text-right w-24 lg:min-w-[5.5rem]">Spent</th>
              <th className="py-2 px-2 font-medium text-right w-24 lg:min-w-[5.5rem]">Received</th>
              <th className="py-2 px-2 font-medium text-center w-16">Actions</th>
            </tr>
          </thead>
          <tbody>
            {transactions.map((tx, index) => (
              <BankTxRow
                key={tx.id}
                tx={tx}
                label={labels.get(tx.id)!}
                rowProps={kbdEnabled ? getRowProps(index) : {}}
                table={props}
                dropdown={{ openSel, search, setOpenSel, setSearch }}
              />
            ))}
          </tbody>
        </table>
        {tab === 'new' && transactions.length > 0 && (
          <div className="px-3 py-2 text-xs text-[var(--ff-text-tertiary)] border-t border-[var(--ff-border-light)]/50 flex gap-4">
            <span><kbd className="font-id">↑↓</kbd> move</span>
            <span><kbd className="font-id">Enter</kbd> accept</span>
            <span><kbd className="font-id">E</kbd> edit</span>
            <span><kbd className="font-id">X</kbd> exclude</span>
            <span><kbd className="font-id">S</kbd> split</span>
          </div>
        )}
      </div>
    </div>
  );
}
