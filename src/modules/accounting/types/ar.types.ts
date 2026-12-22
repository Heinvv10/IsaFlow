/**
 * PRD-060: FibreFlow Accounting Module
 * Accounts Receivable Type Definitions
 */

export type CustomerPaymentStatus = 'draft' | 'confirmed' | 'reconciled' | 'cancelled';
export type CreditNoteType = 'customer' | 'supplier';
/**
 * 'partially_applied' (migration 677): 0 < applied_amount < total_amount. A note
 * whose FIFO walk placed some but not all of its face value is in this state,
 * and the remainder is on-account credit that can still be applied.
 */
export type CreditNoteStatus = 'draft' | 'approved' | 'partially_applied' | 'applied' | 'cancelled';

// ── Customer Payments ────────────────────────────────────────────────────────

export interface CustomerPayment {
  id: string;
  paymentNumber: string;
  clientId: string;
  paymentDate: string;
  totalAmount: number;
  /** `'contra'` (migration 540) = settled by netting, no cash moved. */
  paymentMethod: 'eft' | 'cheque' | 'cash' | 'card' | 'contra' | 'refund';
  bankReference?: string;
  bankAccountId?: string;
  description?: string;
  status: CustomerPaymentStatus;
  glJournalEntryId?: string;
  projectId?: string;
  createdBy: string;
  confirmedBy?: string;
  confirmedAt?: string;
  createdAt: string;
  updatedAt: string;
  // Joined
  clientName?: string;
  allocatedAmount?: number;
  allocations?: CustomerPaymentAllocation[];
}

export interface CustomerPaymentAllocation {
  id: string;
  paymentId: string;
  invoiceId: string;
  amountAllocated: number;
  createdAt: string;
  // Joined
  invoiceNumber?: string;
}

export interface CustomerPaymentCreateInput {
  clientId: string;
  paymentDate: string;
  totalAmount: number;
  /** `'contra'` (migration 540) = settled by netting, no cash moved. */
  paymentMethod?: 'eft' | 'cheque' | 'cash' | 'card' | 'contra' | 'refund';
  bankReference?: string;
  bankAccountId?: string;
  description?: string;
  projectId?: string;
  allocations: { invoiceId: string; amount: number }[];
}

// ── Credit Notes ─────────────────────────────────────────────────────────────

export interface CreditNote {
  id: string;
  creditNoteNumber: string;
  type: CreditNoteType;
  clientId?: string;
  customerInvoiceId?: string;
  supplierId?: string;
  supplierInvoiceId?: string;
  creditDate: string;
  reason?: string;
  subtotal: number;
  taxRate: number;
  taxAmount: number;
  totalAmount: number;
  /** What was actually credited to the linked invoice — the apply path caps at
   *  the invoice's outstanding balance, so this is <= totalAmount. Cancel
   *  reverses THIS, never the face value. */
  appliedAmount: number;
  status: CreditNoteStatus;
  glJournalEntryId?: string;
  projectId?: string;
  /** CC1 / CC2 / BU of the note's one revenue/expense leg (no line table; migration 870). */
  cc1Id?: string;
  cc2Id?: string;
  buId?: string;
  /** SUPPLIER notes (892): the account credited for what the linked bill's legs cannot take, or when unlinked. */
  glAccountId?: string;
  createdBy: string;
  approvedBy?: string;
  approvedAt?: string;
  createdAt: string;
  updatedAt: string;
  // Joined
  clientName?: string;
  supplierName?: string;
  invoiceNumber?: string;
}

export interface CreditNoteCreateInput {
  type: CreditNoteType;
  /** CC1 / CC2 / BU stamped on the revenue (customer) or expense (supplier) leg at approval. */
  cc1Id?: string;
  cc2Id?: string;
  buId?: string;
  clientId?: string;
  customerInvoiceId?: string;
  supplierId?: string;
  supplierInvoiceId?: string;
  creditDate: string;
  reason?: string;
  subtotal: number;
  taxRate?: number;
  /**
   * Exact VAT amount, when the caller already knows it. Rounding subtotal and
   * tax independently can leave subtotal + tax a cent off a known gross, so a
   * caller splitting a VAT-inclusive figure passes the remainder here instead
   * of letting it be re-derived from taxRate.
   */
  taxAmount?: number;
  projectId?: string;
  /**
   * SUPPLIER notes only (migration 892): the account the note credits when it is not linked to a bill
   * with a journal, or for what the bill's legs can no longer take. Held to the bill-line account rule.
   * Omitted: default_expense, as before. A linked note credits the bill's own expense legs first.
   */
  glAccountId?: string;
  /**
   * Migration 988. 'mirror_bill' / 'mirror_bill_ack' only from MCP create_credit_note with mirror_bill (a
   * SUPPLIER note linked to a bill, its VAT taken from the bill as it stood; _ack = the caller acknowledged
   * VAT already reversed and stated the amount): approveCreditNote re-checks it against the bill. Omitted:
   * 'rate'. The REST routes never forward it.
   */
  vatBasis?: 'rate' | 'mirror_bill' | 'mirror_bill_ack';
  /** Migration 988, 'mirror_bill_ack' only: the heuristic matches the caller acknowledged. */
  vatAckMatches?: { journal_entry_id: string; vat_amount: number }[];
}

// ── Customer Write-Offs ──────────────────────────────────────────────────────

export type WriteOffStatus = 'draft' | 'approved' | 'cancelled';

export interface CustomerWriteOff {
  id: string;
  writeOffNumber: string;
  clientId: string;
  invoiceId: string;
  amount: number;
  reason: string;
  writeOffDate: string;
  status: WriteOffStatus;
  glJournalEntryId?: string;
  approvedBy?: string;
  approvedAt?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  // Joined
  clientName?: string;
  invoiceNumber?: string;
}

export interface WriteOffCreateInput {
  clientId: string;
  invoiceId: string;
  amount: number;
  reason: string;
  writeOffDate?: string;
}

// ── Recurring Invoices ───────────────────────────────────────────────────────

export type RecurringInvoiceFrequency = 'weekly' | 'monthly' | 'quarterly' | 'annually';
export type RecurringInvoiceStatus = 'active' | 'paused' | 'completed' | 'cancelled';

/**
 * A template line. Migration 1068: a TYPED line (a template whose amountsAre is set) also carries its VAT type, its NET
 * amount, its VAT and its type's rate as priced when saved (recurringInvoiceLineVat); an untyped one carries none.
 */
export interface RecurringInvoiceLineItem {
  description: string;
  quantity: number;
  unitPrice: number;
  taxRate?: number;
  glAccountId?: string;
  vatType?: string;
  amount?: number;
  taxAmount?: number;
}

export interface RecurringInvoice {
  id: string;
  templateName: string;
  clientId: string;
  projectId?: string;
  frequency: RecurringInvoiceFrequency;
  nextRunDate: string;
  endDate?: string;
  lastRunDate?: string;
  runCount: number;
  status: RecurringInvoiceStatus;
  description?: string;
  lineItems: RecurringInvoiceLineItem[];
  subtotal: number;
  /** The highest line rate (a legacy template: its one rate). */
  taxRate: number;
  /** Migration 1068: how the lines' unit prices were entered; null on a legacy template (one header rate). */
  amountsAre: 'exclusive' | 'inclusive' | null;
  /** Migration 1068: bumped by every edit; the edit page sends it back (recurringInvoiceEditBasis). */
  version: number;
  taxAmount: number;
  totalAmount: number;
  paymentTerms?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  // Joined
  clientName?: string;
}

export interface RecurringInvoiceCreateInput {
  templateName: string;
  clientId: string;
  projectId?: string;
  frequency: RecurringInvoiceFrequency;
  nextRunDate: string;
  endDate?: string;
  description?: string;
  /** Per line `vatType` (standard | zero_rated | exempt), or the legacy header `taxRate` (the standard rate or 0), never both. */
  lineItems: (Pick<RecurringInvoiceLineItem, 'description' | 'quantity' | 'unitPrice' | 'vatType' | 'glAccountId'> & { lineNo?: number })[];
  taxRate?: number;
  /** 'exclusive' (default) | 'inclusive'. */
  amountsAre?: unknown;
  /** The form priced it with no VAT (it read the company as not registered): refused if the company is registered now. */
  noVat?: unknown;
  paymentTerms?: string;
}

// ── Adjustments ──────────────────────────────────────────────────────────────

export type AdjustmentEntityType = 'customer' | 'supplier';
export type AdjustmentType = 'debit' | 'credit';
export type AdjustmentStatus = 'draft' | 'approved' | 'cancelled';

export interface AccountingAdjustment {
  id: string;
  adjustmentNumber: string;
  entityType: AdjustmentEntityType;
  entityId: string;
  adjustmentType: AdjustmentType;
  amount: number;
  reason: string;
  adjustmentDate: string;
  status: AdjustmentStatus;
  glJournalEntryId?: string;
  approvedBy?: string;
  approvedAt?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  // Joined
  entityName?: string;
}

export interface AdjustmentCreateInput {
  entityType: AdjustmentEntityType;
  entityId: string;
  adjustmentType: AdjustmentType;
  amount: number;
  reason: string;
  adjustmentDate?: string;
}
