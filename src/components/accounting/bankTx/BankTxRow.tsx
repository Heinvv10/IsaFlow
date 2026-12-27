/**
 * One bank transaction row: select, date, description, notes, type, then the Selection, Rule,
 * dimension, amount and action cells.
 */

import { useState, useRef, useEffect } from 'react';
import Link from 'next/link';
import { Clock, StickyNote } from 'lucide-react';
import { formatMoney } from '@/lib/money/formatMoney';
import { Select, type SelectOption as KitOption } from '@/components/ui/Select';
import { formatDisplayDate } from '@/utils/dateFormat';
import { BankTxReviewBadge } from './BankTxReviewBadge';
import { TOUCH_PAD, TOUCH_ROW, TOUCH_MIN } from './bankTxTouch';
import type { RowProps } from '../useBankTxKeyboardNav';
import { isPendingFeedRow, PendingFeedBadge } from '../bank-transactions/pendingFeedRow';
import type { AllocType, BankTx, BankTxTableProps } from './bankTxTypes';
import { BankTxSelectionCell, type BankTxDropdownState } from './BankTxSelectionCell';
import { BankTxDimensionCells } from './BankTxDimensionCells';
import { useBankTxSelectSize } from './useBankTxSelectSize';
import { BankTxRowActions } from './BankTxRowActions';

const ALLOC_TYPE_OPTIONS: KitOption[] = [
  { value: 'account', label: 'Account' }, { value: 'supplier', label: 'Supplier' },
  { value: 'customer', label: 'Customer' }, { value: 'transfer', label: 'Transfer' },
];

function fmtCurrency(n: number): string {
  return formatMoney(n);
}

/**
 * Inline-editable notes cell.
 * Renders as gray placeholder text when empty, saves on blur. In the compact view the desktop button is an icon (marked
 * when there is a note) and the input floats over the next columns; the card list below lg shows the text either way.
 */
function NotesCell({
  txId, label, initialValue, onSave, compact,
}: {
  txId: string;
  /** rowLabel(tx), for the accessible name. */
  label: string;
  initialValue: string;
  onSave: (txId: string, value: string) => void;
  compact?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  // Set by Escape: the row's key handler blurs the input before React re-renders, and that blur must not save.
  const discarded = useRef(false);

  // Keep local value in sync if parent reloads transactions
  useEffect(() => { setValue(initialValue); }, [initialValue]);

  function handleBlur() {
    setEditing(false);
    if (!discarded.current && value !== initialValue) {
      onSave(txId, value);
    }
  }

  if (editing) {
    return (
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={e => setValue(e.target.value)}
        onBlur={handleBlur}
        onKeyDown={e => { if (e.key === 'Enter') inputRef.current?.blur(); if (e.key === 'Escape') { discarded.current = true; setValue(initialValue); setEditing(false); } }}
        className={`w-full ${TOUCH_MIN} px-1 py-0.5 rounded bg-[var(--ff-bg-primary)] border border-blue-500/60 text-xs text-[var(--ff-text-primary)] focus:outline-none ${compact ? 'lg:absolute lg:left-0 lg:top-1/2 lg:z-20 lg:w-64 lg:-translate-y-1/2' : ''}`}
        placeholder="Add note..."
        aria-label={`Note, ${label}`}
        autoFocus
      />
    );
  }

  const text = value
    ? <span className="text-[var(--ff-text-secondary)]">{value}</span>
    : <span className="text-[var(--ff-text-tertiary)] italic">Add note...</span>;

  return (
    <button
      type="button"
      onClick={() => { discarded.current = false; setEditing(true); }}
      className={`text-xs truncate max-w-[140px] block text-left ${TOUCH_PAD} hover:text-[var(--ff-text-primary)] transition-colors ${compact
        ? 'lg:relative lg:inline-flex lg:items-center lg:justify-center lg:min-h-6 lg:min-w-6' : 'lg:max-w-[80px]'}`}
      title={value || 'Click to add note'}
      aria-label={value ? `Note, ${label}: ${value}` : `Add note, ${label}`}
    >
      {compact ? (
        <>
          <span aria-hidden="true" className={`max-lg:hidden ${value ? 'text-teal-700 dark:text-teal-400' : 'text-[var(--ff-text-tertiary)]'}`}>
            <StickyNote className="h-3.5 w-3.5" />
            {value && <span data-note-marker className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-amber-500" />}
          </span>
          <span className="lg:hidden">{text}</span>
        </>
      ) : text}
    </button>
  );
}

interface Props {
  tx: BankTx;
  /** rowLabels() entry for this row: the row-scoped half of every control's accessible name. */
  label: string;
  /** Keyboard-nav props for the row; empty when keyboard nav is off for this tab. */
  rowProps: RowProps | Record<string, never>;
  table: BankTxTableProps;
  dropdown: BankTxDropdownState;
}

export function BankTxRow({ tx, label, rowProps, table, dropdown }: Props) {
  const selectSize = useBankTxSelectSize(table.compact);
  const { compact, selectedIds, rowSelections, onToggleSelect, onRowTypeChange, onUpdateNotes, onOpenDetails } = table;
  const isNew = tx.status === 'imported';
  const isAllocated = tx.status === 'allocated';
  const sel = rowSelections[tx.id];
  const rowType: AllocType = sel?.type || 'account';
  const isOpen = dropdown.openSel === tx.id;
  const spent = tx.amount < 0 ? Math.abs(tx.amount) : null;
  const received = tx.amount > 0 ? tx.amount : null;

  const isExcluded = tx.status === 'excluded';
  const fullOnly = compact ? 'lg:hidden' : '';
  // Compact has no Rule column on desktop: the description's tooltip and a screen-reader line say it instead.
  const descriptionTitle = compact
    ? [tx.description, tx.notes && `Note: ${tx.notes}`, tx.allocationRuleName && `Rule: ${tx.allocationRuleName}`].filter(Boolean).join('\n')
    : tx.description;
  const description = (
    <span className={`line-clamp-1 text-xs ${compact ? 'lg:break-all' : 'lg:break-words lg:line-clamp-2'}`} title={descriptionTitle || undefined}>
      {tx.description || '—'}
    </span>
  );

  return (
    <tr
      {...rowProps}
      className={`border-b border-[var(--ff-border-light)]/50 hover:bg-[var(--ff-bg-secondary)]/50 outline-none data-[focused]:bg-[var(--ff-bg-tertiary)] dark:data-[focused]:bg-[var(--ff-bg-secondary)] data-[focused]:ring-1 data-[focused]:ring-inset data-[focused]:ring-[var(--ff-border-secondary)] ${
        isOpen ? 'bg-blue-500/5' : isAllocated ? 'bg-teal-500/5' : ''
      } ${isExcluded ? 'opacity-60' : ''}`}
    >
      <td className="py-1 px-2">
        <label className="max-lg:flex max-lg:h-11 max-lg:w-11 max-lg:items-center max-lg:justify-center">
          <input type="checkbox" checked={selectedIds.has(tx.id)}
            disabled={isPendingFeedRow(tx)}
            onChange={() => onToggleSelect(tx.id)} className="accent-teal-500 max-lg:h-5 max-lg:w-5"
            aria-label={`Select ${label}`} />
        </label>
      </td>
      <td data-label="Date" className="py-1 px-2 tabular-nums text-xs whitespace-nowrap text-[var(--ff-text-secondary)]">
        {formatDisplayDate(tx.transactionDate)}
      </td>
      <td className="py-1 px-2 text-[var(--ff-text-primary)]">
        {onOpenDetails ? (
          <button type="button" onClick={() => onOpenDetails(tx.id)} aria-label={`Details, ${label}`}
            className={`block w-full text-left hover:underline ${TOUCH_ROW}`}>
            {description}
          </button>
        ) : description}
        {compact && tx.allocationRuleName && <span className="sr-only max-lg:hidden">Rule: {tx.allocationRuleName}</span>}
        {isPendingFeedRow(tx) && <PendingFeedBadge />}
        <BankTxReviewBadge tx={tx} />
        {tx.status === 'provisional' && (
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs font-medium bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 ml-1"
            title="Posted by AI — needs evidence">
            <Clock className="h-2.5 w-2.5" /> Provisional
          </span>
        )}
        {tx.needsEvidence && tx.provisionalJeId && (
          <Link href={`/accounting/bank/provisional#${tx.id}`}
            className="ml-1 text-xs text-teal-700 dark:text-teal-400 hover:underline max-lg:inline-flex max-lg:min-h-11 max-lg:items-center">
            Attach slip
          </Link>
        )}
      </td>
      {/* Notes — inline editable */}
      <td data-label="Notes" className={`py-1 px-2 ${compact ? 'lg:relative' : ''}`}>
        {onUpdateNotes ? (
          <NotesCell
            txId={tx.id}
            label={label}
            initialValue={tx.notes || ''}
            onSave={onUpdateNotes}
            compact={compact}
          />
        ) : (
          <span className="text-xs text-[var(--ff-text-tertiary)]">{tx.notes || ''}</span>
        )}
      </td>
      {/* Type dropdown — Account / Supplier / Customer / Transfer */}
      <td data-label="Type" className="py-1 px-2">
        {isNew ? (
          <Select
            label={`Allocation type, ${label}`} labelClassName="sr-only" size={selectSize} touchTarget
            options={ALLOC_TYPE_OPTIONS} value={rowType}
            onChange={v => { if (v) onRowTypeChange(tx.id, v as AllocType); }}
          />
        ) : (
          <span className={`text-xs font-medium ${
            (tx.allocationType || sel?.type) === 'supplier' ? 'text-blue-700 dark:text-blue-400'
            : (tx.allocationType || sel?.type) === 'customer' ? 'text-purple-700 dark:text-purple-400'
            : (tx.allocationType || sel?.type) === 'transfer' ? 'text-orange-700 dark:text-orange-400'
            : 'text-[var(--ff-text-secondary)]'
          }`}>
            {(tx.allocationType || sel?.type) === 'supplier' ? 'Supplier'
             : (tx.allocationType || sel?.type) === 'customer' ? 'Customer'
             : (tx.allocationType || sel?.type) === 'transfer' ? 'Transfer'
             : 'Account'}
          </span>
        )}
      </td>
      {/* Selection — GL account / Supplier / Customer selector */}
      <BankTxSelectionCell tx={tx} sel={sel} rowType={rowType} isNew={isNew} label={label} table={table} dropdown={dropdown} />
      <td data-label="Rule" className={`py-1 px-2 ${fullOnly}`}>
        <span className="text-xs text-[var(--ff-text-tertiary)] truncate max-w-[120px] lg:max-w-[64px] block"
          title={tx.allocationRuleName || ''}>
          {tx.allocationRuleName || '—'}
        </span>
      </td>
      <BankTxDimensionCells tx={tx} sel={sel} rowType={rowType} isNew={isNew} label={label} table={table} />
      <td data-label="Spent" className="py-1 px-2 text-right tabular-nums text-xs text-red-700 dark:text-red-400">
        {spent !== null ? fmtCurrency(spent) : ''}
      </td>
      <td data-label="Received" className="py-1 px-2 text-right tabular-nums text-xs text-teal-700 dark:text-teal-400">
        {received !== null ? fmtCurrency(received) : ''}
      </td>
      <BankTxRowActions tx={tx} label={label} sel={sel} isNew={isNew} isAllocated={isAllocated} isExcluded={isExcluded} table={table} />
    </tr>
  );
}
