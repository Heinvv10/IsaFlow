/**
 * cancel_goods_received (design docs/design/mcp-goods-received.md): a goods received note becomes `cancelled` (with who, when and
 * why), each of its items' quantity_received comes back off its PO line, and the PO status is recomputed (received ->
 * partially_received / approved). Posts nothing. The note is kept, never deleted, and a cancelled note never changes again
 * (migration 1021's trigger).
 *
 * Refused (typed `GoodsReceivedError`, nothing written): another company's or no such note (not_found), a note already cancelled
 * (already_cancelled), a PO that is not approved / partially_received / received / closed (po_not_receivable: in practice a
 * cancelled one, which carries only cancelled notes because every way to cancel a PO refuses a live one, so a live note on it was put
 * there by hand and has no exit in the tools), a note a bill that is neither deleted nor cancelled carries in
 * `supplier_invoices.grn_id` (grn_on_bill, naming them; cancelling or deleting those bills frees it), and a PO line that would keep
 * less than the PO's other live notes still account for once this note is off, which includes falling below zero (receipts_disagree,
 * naming the lines), and a note with an item of a line that is not on the note's PO (items_not_on_po, naming the lines: a legacy row
 * written before 1021's item guard, which the reversal would skip while reporting success). Billed quantity above received quantity
 * after a cancel is allowed, as when a bill arrives first.
 *
 * A note on a CLOSED PO cancels: the PO stays closed (closing is a decision, and nothing else reopens it), the quantities come back,
 * and the records of the status it was closed from follow the receipts (`receiptStatus` is that status), so a later reopen is right.
 *
 * The write is migration 1021's `goods_received_note_cancel` (SECURITY DEFINER: app_user has no UPDATE or DELETE on the notes or their
 * items). It re-decides every refusal under the note lock and answers it instead of writing. This service keeps the guards that
 * name things, the locks and the audit row.
 *
 * Stock (Phase C1): the movements the receipt wrote for tracked items are reversed with it, dated as they were. A cancel that would
 * leave an item below zero on that day or a later one (its stock has since been issued) is refused: insufficient_stock, naming the
 * items. A receipt taken before its items were tracked wrote no movement, so its cancel reverses none. The reversal is written BEFORE
 * the function is called, because the function refuses a note whose movements are not reversed (`stock_not_reversed`, migration 1070:
 * the previous release does not reverse them); the savepoint undoes it with any later refusal.
 *
 * Locks: the PO row FOR UPDATE -> its po_items FOR UPDATE -> the items it put into stock FOR NO KEY UPDATE -> (in the function) the note FOR UPDATE, every wait under ONE row-lock
 * budget (5 s, `withRowLockBudget`: PURCHASE_ORDER_LOCK_TIMEOUT for the PO rows, ROW_LOCK_TIMEOUT for the note; typed, retryable,
 * nothing written). NO number lock 620 (merge-gate finding 5): the cancel assigns no number, and it only ever frees an external
 * reference (live -> cancelled), so a create's check under 620 reads a note it cannot be wrong about, with the partial unique index
 * behind it; holding 620 while blocked on a PO row stalled every create of the company. A bill naming the note (create, restore)
 * holds it FOR SHARE (`goods_received_note_hold`) until it commits, after any PO lock it takes: the note lock waits for that bill and
 * the bill check after it sees the bill, or the bill waits and reads `cancelled`.
 *
 * Who: owner, admin and manager (the tool's write fence). The function decides it again for a direct caller and answers
 * `role_not_allowed` (typed, nothing written) to any other member.
 */
import { sql, withSavepoint } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { logAuditOrThrow } from '../core/auditTrailService';
import { ROW_LOCK_BUDGET_MS, RowLockTimeoutError, withRowLockBudget } from '../core/rowLockBudget';
import { PurchaseOrderLockTimeoutError } from './purchaseOrderErrors';
import { prepareCancelStock, writeReceiptStock } from './goodsReceivedStock';
import { GoodsReceivedError } from './goodsReceivedValidation';

export const CANCEL_REASON_MAX = 500;
const CANCELLABLE_PO_STATUSES: readonly string[] = ['approved', 'partially_received', 'received', 'closed'];
const BILLS_SHOWN = 10;

export interface CancelledGoodsReceived {
  grnId: string;
  grnNumber: string;
  poId: string;
  poNumber: string;
  poStatusBefore: string;
  poStatusAfter: string;
  /** What the receipts now give (received / partially_received / approved): the PO's status, or for a closed PO the status it would reopen to. */
  receiptStatus: string;
  items: Array<{ poItemId: string; quantityReceived: number; quantityRejected: number }>;
  /** Stock movements reversed (0: the receipt wrote none). */
  stockReversed: number;
}

export interface NoteForCancel { poId: string; poNumber: string; poStatus: string; grnNumber: string; status: string }

/**
 * The note's PO row FOR UPDATE (reached through the note, ONE company filter: the PO's, the note tied to the PO's company by the
 * join) and its lines, both waits bounded by `deadline` (PurchaseOrderLockTimeoutError). Null when the note is not this company's.
 * The note's status read here is stable: only the cancel changes it, and the cancel holds this PO lock first. No number lock.
 */
export async function lockNoteForCancel(companyId: string, grnId: string, deadline = Date.now() + ROW_LOCK_BUDGET_MS): Promise<NoteForCancel | null> {
  const row = await withRowLockBudget(async () => {
    const found = ((await sql`
      SELECT po.id::text AS po_id, po.po_number, po.status AS po_status, g.grn_number, g.status
        FROM goods_received_notes g JOIN purchase_orders po ON po.id = g.purchase_order_id AND po.company_id = g.company_id
       WHERE g.id = ${grnId}::uuid AND po.company_id = ${companyId}::uuid
         FOR UPDATE OF po
    `) as DbRow[])[0];
    if (found) await sql`SELECT pi.id FROM po_items pi WHERE pi.purchase_order_id = ${String(found.po_id)}::uuid ORDER BY pi.id FOR UPDATE OF pi`;
    return found;
  }, () => new PurchaseOrderLockTimeoutError(), { deadline });
  if (!row) return null;
  // Re-read after the lock (a fresh statement): the join above could return the note as it was before a cancel that held the PO.
  const note = ((await sql`SELECT status FROM goods_received_notes WHERE id = ${grnId}::uuid AND purchase_order_id = ${String(row.po_id)}::uuid`) as DbRow[])[0];
  return {
    poId: String(row.po_id), poNumber: String(row.po_number), poStatus: String(row.po_status), grnNumber: String(row.grn_number),
    status: String(note?.status ?? row.status),
  };
}

async function onBillRefusal(companyId: string, grnId: string, grnNumber: string): Promise<GoodsReceivedError> {
  const bills = (await sql`
    SELECT si.id::text AS id, si.invoice_number, count(*) OVER ()::int AS n FROM supplier_invoices si
     WHERE si.company_id = ${companyId}::uuid AND si.grn_id = ${grnId}::uuid AND si.deleted_at IS NULL AND si.status IS DISTINCT FROM 'cancelled'
     ORDER BY si.invoice_number, si.id LIMIT ${BILLS_SHOWN}
  `) as DbRow[];
  const total = Number(bills[0]?.n ?? 0);
  const named = bills.map((b) => `${String(b.invoice_number)} (${String(b.id)})`).join(', ');
  return new GoodsReceivedError(
    `${grnNumber} is on ${total === 1 ? 'a bill' : `${total} bills`}: ${named}${total > bills.length ? ` and ${total - bills.length} more` : ''}. Cancel or delete ${total === 1 ? 'that bill' : 'those bills'} first (a paid bill needs its payment reversed before it can be cancelled), then cancel the note`,
    'grn_on_bill', { bills: bills.map((b) => ({ id: String(b.id), invoiceNumber: String(b.invoice_number) })), billsTotal: total });
}

/** The PO is not one that takes notes (a cancelled PO, in practice): nothing in the tools can mend it, so no exit is promised. */
const notReceivable = (poStatus: string) => new GoodsReceivedError(
  `The purchase order is ${poStatus.replace(/_/g, ' ')}, so this goods received note cannot be cancelled here: a ${poStatus.replace(/_/g, ' ')} purchase order should hold no live notes, and this one was changed outside the tools; ask IsaFlow support to repair it`,
  'po_not_receivable', { poStatus });

/** The note's items that name a line not on its PO (ordered), read before the definer is called: it refuses the same, under the lock. */
async function itemsNotOnPo(grnId: string, poId: string): Promise<string[]> {
  const rows = (await sql`
    SELECT DISTINCT gi.po_item_id::text AS po_item_id FROM grn_items gi
     WHERE gi.grn_id = ${grnId}::uuid
       AND NOT EXISTS (SELECT 1 FROM po_items pi WHERE pi.id = gi.po_item_id AND pi.purchase_order_id = ${poId}::uuid)
     ORDER BY 1
  `) as DbRow[];
  return rows.map((r) => String(r.po_item_id));
}

const notOnPoRefusal = (grnNumber: string, notOnPo: string[]) => new GoodsReceivedError(
  `${grnNumber} cannot be cancelled: ${notOnPo.length === 1 ? 'an item names a line' : `${notOnPo.length} items name lines`} that ${notOnPo.length === 1 ? 'is' : 'are'} not on its purchase order, so its quantities cannot all come back; ask IsaFlow support to repair it. Nothing was written`,
  'items_not_on_po', { notOnPo });

async function disagreeRefusal(companyId: string, grnId: string, poId: string, grnNumber: string): Promise<GoodsReceivedError> {
  // The function's own predicate, in SQL numerics (gate at c63b1e26, nit 3: JS numbers made 0.30 - 0.20 < 0.10 true and flagged a
  // balanced line): the line less this note's quantity would fall below what the PO's other live notes account for.
  const short = (await sql`
    SELECT * FROM (WITH mine AS (
      SELECT gi.po_item_id, sum(gi.quantity_received) AS note_received FROM grn_items gi WHERE gi.grn_id = ${grnId}::uuid GROUP BY gi.po_item_id
    )
    SELECT m.po_item_id::text AS po_item_id, COALESCE(pi.quantity_received, 0) AS line_received, m.note_received,
           COALESCE((SELECT sum(g2i.quantity_received) FROM grn_items g2i JOIN goods_received_notes g2 ON g2.id = g2i.grn_id
                      WHERE g2i.po_item_id = pi.id AND g2.id <> ${grnId}::uuid AND g2.purchase_order_id = ${poId}::uuid
                        AND g2.company_id = ${companyId}::uuid AND g2.status IS DISTINCT FROM 'cancelled'), 0) AS other_notes_received
      FROM mine m JOIN po_items pi ON pi.id = m.po_item_id AND pi.purchase_order_id = ${poId}::uuid
     WHERE m.note_received > 0) d
     WHERE d.line_received - d.note_received < d.other_notes_received
     ORDER BY d.po_item_id
  `) as DbRow[];
  return new GoodsReceivedError(
    `${grnNumber} cannot be cancelled: ${short.length === 1 ? 'a purchase order line would keep' : `${short.length} purchase order lines would keep`} less received quantity than the purchase order's other live notes still account for, so the quantities no longer follow the notes; ask IsaFlow support to repair them. Nothing was written`,
    'receipts_disagree',
    { disagreeing: short.map((l) => ({
      poItemId: String(l.po_item_id), lineReceived: Number(l.line_received), noteReceived: Number(l.note_received), otherNotesReceived: Number(l.other_notes_received),
    })) });
}

export async function cancelGoodsReceived(
  companyId: string, grnId: string, reason: string, opts: { userId: string; via: string },
): Promise<CancelledGoodsReceived> {
  const why = reason.trim();
  // The table's rule (1021: cancel_reason ~ '\S'): at least one non-whitespace character.
  if (!/\S/.test(why) || why.length > CANCEL_REASON_MAX) throw new GoodsReceivedError(`Give a reason of at most ${CANCEL_REASON_MAX} characters to cancel a goods received note`);
  return withSavepoint('cancel_goods_received', async () => {
    // ONE budget for every row-lock wait of the cancel: the PO rows here, the note in the function.
    const deadline = Date.now() + ROW_LOCK_BUDGET_MS;
    const note = await lockNoteForCancel(companyId, grnId, deadline);
    if (!note) throw new GoodsReceivedError('Goods received note not found', 'not_found');
    const { poId, grnNumber } = note;
    if (note.status === 'cancelled') throw new GoodsReceivedError(`${grnNumber} is already cancelled`, 'already_cancelled');
    if (!CANCELLABLE_PO_STATUSES.includes(note.poStatus)) throw notReceivable(note.poStatus);
    const items = (await sql`
      SELECT gi.po_item_id::text AS po_item_id, gi.quantity_received, COALESCE(gi.quantity_rejected, 0) AS quantity_rejected
        FROM grn_items gi JOIN goods_received_notes g ON g.id = gi.grn_id AND g.company_id = ${companyId}::uuid
       WHERE gi.grn_id = ${grnId}::uuid ORDER BY gi.po_item_id, gi.id
    `) as DbRow[];
    // Decided on this read, before the function waits on the note lock (items never change: no UPDATE privilege, and an item goes in
    // only with its note); the function re-decides it for a direct caller.
    const notOnPo = await itemsNotOnPo(grnId, poId);
    if (notOnPo.length > 0) throw notOnPoRefusal(grnNumber, notOnPo);
    const stock = await prepareCancelStock(companyId, grnId, deadline);
    if (stock) await writeReceiptStock(stock, grnId, opts.userId);

    const done = (await withRowLockBudget(
      async () => (await sql`SELECT outcome, po_status, receipt_status FROM public.goods_received_note_cancel(${grnId}::uuid, ${why})`) as DbRow[],
      () => new RowLockTimeoutError(`Goods received note ${grnNumber}`), { deadline }))[0];
    const outcome = String(done?.outcome ?? 'not_found');
    if (outcome === 'role_not_allowed') {
      throw new GoodsReceivedError('Only the owner, admin and manager roles may cancel a goods received note; ask one of them to cancel it', 'role_not_allowed');
    }
    if (outcome === 'grn_on_bill') throw await onBillRefusal(companyId, grnId, grnNumber);
    if (outcome === 'already_cancelled') throw new GoodsReceivedError(`${grnNumber} is already cancelled`, 'already_cancelled');
    if (outcome === 'po_not_receivable') throw notReceivable(String(done!.po_status));
    if (outcome === 'receipts_disagree') throw await disagreeRefusal(companyId, grnId, poId, grnNumber);
    if (outcome === 'items_not_on_po') throw notOnPoRefusal(grnNumber, await itemsNotOnPo(grnId, poId));
    if (outcome === 'stock_not_reversed') throw new Error(`goods received note ${grnId}: its stock movements are not all reversed`);
    if (outcome !== 'cancelled') throw new GoodsReceivedError('Goods received note not found', 'not_found');
    const after = String(done!.po_status);
    const receiptStatus = String(done!.receipt_status);
    const stockReversed = stock?.movements.length ?? 0;

    await logAuditOrThrow({
      companyId, userId: opts.userId, action: 'update', entityType: 'goods_received_note', entityId: grnId, entityRef: grnNumber,
      changes: {
        fields: [{ field: 'status', old: note.status, new: 'cancelled', label: 'Status' }],
        metadata: {
          cancelled: 'true', reason: why, source: opts.via, purchase_order_id: poId, po_number: note.poNumber.slice(0, 100),
          po_status_before: note.poStatus, po_status_after: after, receipt_status: receiptStatus, lines: String(items.length),
          ...(stockReversed > 0 ? { stock_movements_reversed: String(stockReversed) } : {}),
        },
      },
    });
    return {
      grnId, grnNumber, poId, poNumber: note.poNumber, poStatusBefore: note.poStatus, poStatusAfter: after, receiptStatus,
      items: items.map((i) => ({ poItemId: String(i.po_item_id), quantityReceived: Number(i.quantity_received), quantityRejected: Number(i.quantity_rejected) })),
      stockReversed,
    };
  });
}
