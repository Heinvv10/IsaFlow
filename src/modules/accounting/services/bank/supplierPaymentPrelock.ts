/**
 * The bills a bank line's supplier payment may settle are held BEFORE its journal takes a number: a new supplier credit
 * note holds its bill and then takes the number (holdSupplierBill), so the other order deadlocks. A request that posts
 * many lines (the rule sweep, the bulk allocate tool) holds the bills of all of them before its first journal: the lines
 * first (id order), then the bills, as a single allocation does. A bulk allocation that cannot hold them all is refused
 * whole; the rule sweep skips only the lines whose bill is busy.
 */
import { sql, withSavepoint } from '@/lib/neon';
import { fetchOpenSupplierBills } from '../ap/openSupplierBills';
import { SupplierPaymentRefusal } from '../ap/supplierPaymentRefusal';
import { requireRequestTransaction } from '../core/requestTransaction';
import { isLockContention } from '../core/lockContention';
import type { AutoApplyMode } from '../shared/autoAllocateStrategy';

export interface SupplierBillClaim { supplierId?: string; billId?: string; autoApply?: AutoApplyMode }

/**
 * Run `take` with each lock wait bounded; a wait that fails refuses the request before it has written anything. In a
 * savepoint: the refusal gives back what `take` had locked and leaves the transaction usable.
 */
async function orRefuseBusy<T>(take: () => Promise<T>, wait = '5s'): Promise<T> {
  const client = requireRequestTransaction('supplierPaymentPrelock');
  try {
    return await withSavepoint('supplier_bill_hold', async () => {
      await client.query(`SET LOCAL lock_timeout = '${wait}'`);
      const taken = await take();
      await client.query('SET LOCAL lock_timeout = DEFAULT');
      return taken;
    });
  } catch (err) {
    if (isLockContention(err)) {
      throw new SupplierPaymentRefusal('Busy: another request holds one of these bills — nothing was booked or changed; try again in a moment.',
        { retryable: true, held: true });
    }
    throw err;
  }
}

/** Every open bill of each supplier a payment may be applied to. */
async function openBillsOf(companyId: string, payments: readonly SupplierBillClaim[]): Promise<Map<string, string[]>> {
  const applying = payments.filter((p) => !p.billId && p.supplierId && p.autoApply !== 'none');
  const bills = new Map<string, string[]>();
  for (const supplierId of new Set(applying.map((p) => p.supplierId!.toLowerCase()))) {
    const open = await fetchOpenSupplierBills(companyId, supplierId, true, { forUpdate: false });
    bills.set(supplierId, open.map((b) => b.invoiceId.toLowerCase()));
  }
  return bills;
}

/**
 * A bill the payment names, else every open bill of the supplier it may be applied to. All of the request's bills are taken
 * in ONE statement, in id order (the order bulk note approval and a named allocation use), never supplier by supplier.
 */
export async function holdBillsForSupplierPayments(
  companyId: string, payments: readonly SupplierBillClaim[],
): Promise<void> {
  const ids = new Set(payments.flatMap((p) => (p.billId ? [p.billId.toLowerCase()] : [])));
  for (const bills of (await openBillsOf(companyId, payments)).values()) for (const id of bills) ids.add(id);
  if (ids.size === 0) return;
  await orRefuseBusy(() => sql`SELECT id FROM supplier_invoices WHERE company_id = ${companyId}::UUID AND id = ANY(${[...ids]}::UUID[]) ORDER BY id FOR UPDATE`);
}

export const BILL_BUSY = 'Busy: another request holds this bill — it was not cancelled; try again in a moment.';

/**
 * A bulk cancel answers for each bill on its own: every bill it can get is held before the first cancel numbers a journal,
 * in id order; one held elsewhere past the wait is returned, to be reported busy and left alone.
 */
export async function holdBillsOneByOne(companyId: string, billIds: readonly string[]): Promise<Set<string>> {
  const busy = new Set<string>();
  for (const billId of billIds) {
    try {
      await withSavepoint('bulk_cancel_bill', () => holdBillsForSupplierPayments(companyId, [{ billId }]));
    } catch (err) {
      if (!(err instanceof SupplierPaymentRefusal)) throw err;
      busy.add(billId);
    }
  }
  return busy;
}

/**
 * Undoing several lines: each reversal holds its bill and then numbers a journal, so the bills of all of them are held
 * before the first. Lines, then payments, then bills, each in id order, as an allocation of one payment takes them.
 */
export async function holdBillsOfReversals(companyId: string, lineIds: readonly string[], journalIds: readonly string[]): Promise<void> {
  if (lineIds.length < 2 || journalIds.length === 0) return;
  const paid = await orRefuseBusy(async () => {
    await sql`SELECT id FROM bank_transactions WHERE company_id = ${companyId}::UUID AND id = ANY(${[...lineIds]}::UUID[]) ORDER BY id FOR UPDATE`;
    const payments = (await sql`
      SELECT id::TEXT AS id FROM supplier_payments
      WHERE company_id = ${companyId}::UUID AND gl_journal_entry_id = ANY(${[...journalIds]}::UUID[]) AND status <> 'cancelled'
      ORDER BY id FOR UPDATE`) as { id: string }[];
    return (await sql`SELECT invoice_id::TEXT AS id FROM payment_allocations WHERE payment_id = ANY(${payments.map((p) => p.id)}::UUID[])`) as { id: string }[];
  });
  await holdBillsForSupplierPayments(companyId, paid.map((b) => ({ billId: b.id })));
}

/** Money out and still to be posted; a line a peer holds is left to the line's own lock, which skips it. */
async function holdLines<T extends { id: string }>(companyId: string, lines: readonly T[]): Promise<T[]> {
  if (lines.length === 0) return [];
  const rows = (await sql`
    SELECT id::TEXT AS id FROM bank_transactions
    WHERE id = ANY(${lines.map((l) => l.id)}::UUID[]) AND company_id = ${companyId}::UUID
      AND status = 'imported' AND amount < 0 AND reconciliation_id IS NULL AND feed_state = 'posted'
    ORDER BY id FOR UPDATE SKIP LOCKED`) as { id: string }[];
  const held = new Set(rows.map((r) => r.id.toLowerCase()));
  return lines.filter((l) => held.has(l.id.toLowerCase()));
}

/** A bulk allocation: every bill of every line, or the whole request is refused. */
export async function preLockSupplierPayments(
  companyId: string, lines: readonly (SupplierBillClaim & { id: string })[],
): Promise<void> {
  await holdBillsForSupplierPayments(companyId, await holdLines(companyId, lines));
}

/**
 * Bills one at a time in id order, under ONE wait shared by all of them. A bill once taken is never given back, so a
 * peer queued on it cannot take it from the sweep; once the wait is spent, the rest are taken only if free.
 */
async function holdWhatComes(companyId: string, ids: readonly string[], waitMs = 2000): Promise<Set<string>> {
  // One statement when nothing is busy. NOWAIT: a failed try holds nothing for a peer to queue behind.
  try {
    await orRefuseBusy(() => sql`SELECT id FROM supplier_invoices WHERE company_id = ${companyId}::UUID AND id = ANY(${ids}::UUID[]) ORDER BY id FOR UPDATE NOWAIT`);
    return new Set(ids);
  } catch (err) {
    if (!(err instanceof SupplierPaymentRefusal)) throw err;
  }
  const got = new Set<string>();
  const deadline = Date.now() + waitMs;
  for (const [i, id] of ids.entries()) {
    const left = deadline - Date.now();
    if (left <= 0) {
      const free = (await sql`SELECT id::TEXT AS id FROM supplier_invoices
        WHERE company_id = ${companyId}::UUID AND id = ANY(${ids.slice(i)}::UUID[]) ORDER BY id FOR UPDATE SKIP LOCKED`) as { id: string }[];
      for (const r of free) got.add(r.id.toLowerCase());
      break;
    }
    try {
      await orRefuseBusy(() => sql`SELECT id FROM supplier_invoices WHERE company_id = ${companyId}::UUID AND id = ${id}::UUID FOR UPDATE`, `${left}ms`);
      got.add(id);
    } catch (err) {
      if (!(err instanceof SupplierPaymentRefusal)) throw err;
    }
  }
  return got;
}

/**
 * The rule sweep: returns the lines that would be applied to a busy bill; the sweep skips them whole, so it takes no
 * number for them.
 */
export async function preLockSweepSupplierPayments(
  companyId: string, lines: readonly (SupplierBillClaim & { id: string })[], paying: Set<string> = new Set(),
): Promise<Set<string>> {
  const applying = await holdLines(companyId, lines);
  const bills = await openBillsOf(companyId, applying);
  for (const l of applying) if (l.autoApply !== 'none' && bills.get(l.supplierId!.toLowerCase())?.length) paying.add(l.id.toLowerCase());
  const ids = [...new Set([...bills.values()].flat())];
  if (ids.length === 0) return new Set();
  const got = await holdWhatComes(companyId, [...ids].sort());
  const busy = (supplierId: string) => (bills.get(supplierId.toLowerCase()) ?? []).some((id) => !got.has(id));
  return new Set(applying.filter((l) => l.autoApply !== 'none' && busy(l.supplierId!)).map((l) => l.id));
}
