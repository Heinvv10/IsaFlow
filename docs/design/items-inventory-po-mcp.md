# Items, Inventory & Purchase Orders — MCP design note

Status: Phase A in build (2026-11-18). Brief: Hein, 2026-11-18. It replaces `brief-isaflow-po-migration-mcp-20261118`.

## Why

IsaFlow has three stock models and two PO models, and no MCP write tool for any of them. Velocity Fibre's Sage data
(383 items, 757 POs PO0000197–953 worth R80.95m, with a PDF for each) cannot be migrated until there is one model and tools
that are idempotent on `external_ref`.

## Canonical model (decided)

| Concern | Canonical | Retired / legacy |
|---|---|---|
| Item catalogue | `items` (+ `item_categories`) | `products`, `product_categories`, `stock_items`: no new writes. Velocity has 0 `products` rows on prod (18 Nov). |
| Stock | `stock_movements` rows against `items.id` (`item_id`), with their own `company_id` | `stock_levels`: a cache only, never the source of truth. `product_id` stays for legacy rows. |
| Locations | `warehouses` (+ `location_type`: warehouse / site / vehicle) | 5 seeded rows with `company_id IS NULL` are not tenant data and are never returned. |
| Purchase orders | `purchase_orders` + `po_items`: bills already link through `supplier_invoice_items.po_item_id`, budget "committed" reads them, and they carry cc1/cc2/bu | `supplier_purchase_orders`: **retired in Phase B** (Hein, 18 Nov). Its rows migrate into `purchase_orders` and its UI points at the canonical table. |

The tenant gap: `stock_movements` and `stock_levels` have no `company_id` and no RLS. Phase A adds `company_id`, backfills
it from `products.company_id`, adds a BEFORE INSERT trigger (SECURITY INVOKER) that fills a missing `company_id` from the row's
product, and gives both tables the same RLS policies as `items`. Tenant scope is therefore trigger + RLS; there is no NOT NULL
CHECK (a movement of a product with no company stays NULL, and only a superuser or owner can write one: master's valuation
tests do). A row's `product_id` and `item_id` must belong to its company: composite FKs (on `stock_movements` and `stock_levels` for the product, on `stock_movements` for the item; FK checks ignore RLS), and a trigger on the four line tables for the item.
`po_items` gets the same treatment in Phase B.

## Phase A — item master

Columns added to `items`: `external_system`, `external_ref`, `external_document_number` (unique per company on
system + ref when present, because an item is a catalogue entry, not a document), `inventory_tracked` (default false),
`purchase_price` (= `cost_price`, kept), `sales_price` (= `selling_price_excl`, kept). The existing columns are reused:
tax types = `vat_on_sales` / `vat_on_purchases`, default GL = `sales_account_id` / `purchases_account_id`, type =
`item_type` (physical | service), `is_active`. A Sage "service" code with a work-unit counter imports as `service` with
`inventory_tracked = false`, so it never becomes stock.

Tools: `list_items` (rewrite: cursor, filters, external ref), `get_item`, `bulk_upsert_items` (≤500 rows, match on
external ref first and then on code; a row whose ref and code hit two different items is refused), `update_item`,
`deactivate_item`, `list_item_categories`, `upsert_item_category`, and `find_by_external_ref` kind `item` (Sage code `item`).
New scopes: `read:items`, `write:items`.

Document lines: `item_id` is added to `po_items`, `supplier_invoice_items`, `customer_invoice_items` and `customer_quote_lines`.
A line with an `item_id` and no `gl_account_id` takes the item's purchase account (POs, bills) or sales account (invoices,
quotes). An inactive item or one from another company is refused. Dimensions work as they do today.

Every write tool takes: the `company_id` guard, `idempotency_key`, `dry_run` (the same guards as the live path, and it does
not consume the key), an audit row, all-or-nothing batches, and a refusal reason per row.

## Phase B — purchase orders

Phase B builds on draft PR #1591 (`feat/mcp-purchase-orders-20261118`, the narrower PO-migration brief): its migration 1001 already adds `external_ref` to `purchase_orders`, the `closed` status and `purchase_order` upload targets, and its `bulk_create_purchase_orders` and `list_purchase_orders` tools. Phase B adds the rest.

Statuses: `draft | approved (MCP "open") | partially_received | received | billed | closed | cancelled`. The existing
`submitted` status stays for the UI. Sage mapping (the Sage migration): Pending/Overdue → draft (unapproved, approved in IsaFlow; `open` remains available to other callers), **Invoiced → closed** (the imported POs have no
linked IsaFlow bills; `billed` is kept for the status a linked bill sets), Cancelled → cancelled. An explicit
`po_number` is honoured exactly and a duplicate is refused. After an import, the `purchase_order` counter moves to max + 1.
Nothing posts to the GL. Committed = open PO lines less billed (`budgets/remainingCommitted.ts` already does this; it
gains no statuses, so billed, closed and cancelled POs commit nothing). Attachments: `entity_type = purchase_order`.

### Phase B: SPO retirement (migration 1022, 2026-11-20)

`supplier_purchase_orders` (247) is retired into `purchase_orders` + `po_items`. The migration:

- copies every legacy header and line **under its own id**, so a bill header naming a legacy id names its canonical copy;
  figures as stored (the legacy `line_total` is net: the SPO writer stored round(quantity x unit_price, 2) with the VAT in
  `tax_amount`), quantity to 2 dp, `unit_price` = `line_total / quantity` at 6 dp (1001's effective price: a discount is
  in it). A line whose 2-dp quantity is 0 or cannot give its total back to the cent is copied as 1 unit at its total, with
  "(qty <original> @ <price>)" in its description. `item_id` / `gl_account_id` only when they are the company's;
- maps statuses: draft and cancelled stay; sent -> approved, partially_received and received stay; invoiced /
  partially_invoiced open by quantity (received / partially_received / approved). Copies keep their unbilled remainder in
  committed (Hein, 20 Nov): committed now nets header billing (`budgets/remainingHeaderBilled`; a legacy bill can name a legacy
  order only by its header), so a partly billed copy commits exactly what is left. A copy is closed only when it is fully
  billed (the billing committed nets reaches its billing basis, and is above 0) or when it was invoiced and no live bill names
  it, with a NOTICE. A copy closed as fully billed is closed BY BILLING (`closed_by_billing`, migration 1016): an unlink, a bill
  cancel or a bill delete that leaves it under-billed reopens it, and until then it commits whatever becomes unbilled; a copy
  closed as invoiced-with-no-bill is not, and no app path reopens it (`set_purchase_order_status` needs an `external_ref`). A
  NOTICE per company and order month gives what entered committed and the billing that nets it;
- puts `internal_notes` and `project_id` (no canonical column) into `notes`, and a CC1 / CC2 `cost_center_id` on every
  line (another company's centre goes to `notes`, where the cost-centre usage guard no longer sees it); `approved_by` /
  `approved_at` stay NULL (no reader needs them); a missing order date takes the created date in SAST; a NULL line tax rate
  takes the header's, else 15, and a NULL tax amount is worked out;
- never fails on a number the canonical table holds: the copy takes `-SPO`, `-SPO2`, ... with "was SPO <number>" in its
  notes and a NOTICE. No copy carries `external_ref`;
- skips with a WARNING, leaving the row in the legacy table: another company's supplier, an id that is another company's
  purchase order, a negative line total, or a line id `po_items` holds. A NOTICE counts them per reason, and the migration
  RAISES unless copied + skipped = the legacy orders it set out to copy. Any OTHER refusal (each order copies in its own
  sub-transaction: a check / not-null / unique / foreign-key constraint or a numeric overflow) is named in a WARNING and then
  ABORTS the migration (nothing copied, the legacy tables stay writable), rather than a green release with orders behind it. It refuses to run at all for a role that
  does not bypass row security (it would see no rows); production's deploy role `postgres` is BYPASSRLS;
- raises the `purchase_order` counter past a copied number of its own form (never back) and runs
  `purchase_order_bill_links_backfill` for each company copied;
- makes both legacy tables refuse INSERT and UPDATE (ENABLE ALWAYS). DELETE is allowed: the copies are independent orders the
  app edits and deletes, so no rule tied to them could hold, and the Demo wipe deletes the legacy rows. Not dropped.

The legacy pages redirect to `/accounting/purchase-orders` (same id), the legacy route and `purchaseOrderService` are
deleted, and every reader (the supplier POs report, both PDFs, supplier merge, the cost-centre guard, the NL-query
allowlist) reads the canonical tables. Tests: `tests/integration/spo-retire-1022*.int.test.ts`.

## Phase C — inventory (company setting `inventory_mode`, default `expense`)

`expense`: quantity only, no stock journal (today's behaviour). `perpetual`: a receipt posts DR Inventory and CR the
GRNI/AP side, and an issue posts DR COS or project (cc2/bu) and CR Inventory. Costing is weighted average per item and
company, recomputed on each inbound movement; an issue is costed at the average on hand at its timestamp. Stocktake
converts an absolute count to a delta movement. `reconcile_inventory` compares the subledger value with the GL inventory
account; the expected difference is 0.00. Open before Phase C (to be grilled then): the inventory and GRNI accounts, and
how a receipt and a bill on the same PO line avoid a double debit.

### Phase C ruling and split (Hein, 2026-12-23): quantities and GL value

Built in two parts. **C1 is quantities only and posts nothing.** C2 adds GL value behind `inventory_mode` and starts only after Hein
has decided the accounts and the receipt-versus-bill double debit. The ledger is `stock_movements`, as decided above; the
`inventory_movements` table proposed in `docs/plans/inventory-integration-plan.md` is not built.

**Opt-in.** Everything in C1 applies only to an item with `inventory_tracked = true` (default false). A receipt of any other line
behaves exactly as before.

**C1 rules**

1. A tracked item's stock is the signed sum of its `stock_movements` rows. `items.current_qty` is a cache of that sum, written only by
   the stock ledger service in the same transaction. The items API no longer writes `current_qty` for a tracked item.
2. `stock_movements` accepts a row with `item_id` and no `product_id`. An item row must have `company_id`, `movement_date` and
   `warehouse_id`. Legacy product rows are untouched. Item rows are append-only: a correction is a reversing row, of the opposite type.
3. C1 records no cost on item rows (NULL, never 0). Perpetual mode starts from an opening stock import at its cutover date, so it
   never needs a cost for an earlier quantity.
4. A receipt writes one `grn` movement for each line whose PO line names a tracked item, for the quantity received, dated the received
   date. Cancelling a receipt reverses the movements that receipt wrote, and no others: a receipt taken before the item was tracked
   wrote none, so it reverses none.
5. Issues, transfers, adjustments and stocktakes are `stock_documents` (number, date, reason, cost centres, business unit, status) with
   movements as their lines. The header is where C2 will attach the journal. Every movement needs its own `source_line_id` (the database
   requires one, unique per document type), so a transfer has two lines: one out, one in.
6. A stocktake records the counted quantity and writes the difference as a movement. A count that agrees writes no movement.
7. Stock never goes negative. A movement is refused when it would take the item's running balance in that warehouse below zero on its
   own date or any later date. This also applies to cancelling a receipt whose stock has since been issued, and to back-dated rows.
   Back-dating is otherwise allowed in C1. A future date is refused.
8. Locks: a caller's own locks first (PO, then its lines), then the item rows `FOR NO KEY UPDATE` in id order, under the 5 s row-lock
   budget. Item rows are locked before any balance is read. Not `FOR UPDATE` (amended 2026-12-23): it conflicts with the `FOR KEY
   SHARE` lock that every document line naming the item takes through its foreign key, so a receipt of items A and B could deadlock
   with an invoice naming B then A. `FOR NO KEY UPDATE` still makes two stock writers of one item wait for each other. To keep it,
   the ledger's own UPDATE of `items` names no key column, and `items` has no `BEFORE UPDATE` row trigger.
9. Each company has its own warehouses. The seeded rows with no company are never used or returned. A company's default warehouse is
   created the first time one is needed. A company with none marked default uses its `MAIN`. An inactive
   one receives nothing: refused.
10. Stock is never put on a deleted item, and a tracked item with stock is not deleted (`deleted_at`; the database refuses it too). An
   inactive item is not deleted: it keeps its stock and still receives goods on order, because goods that arrive must be recorded. A tracked item is not merged into an untracked one. A merge that leaves a row naming the duplicate is refused and takes back what it moved. A Sage re-import does not change whether an item is tracked.
11. A quantity entered on an item is never replaced silently, and no opening movement is ever written for the user. It is mostly the opening
   quantity of New Item: `opening_qty` is stored and copied into `current_qty`; `PUT /api/accounting/items` can also set `current_qty`. Over such a
   quantity other than 0, tracking is not turned on, and an item tracked before migration 1070 does not get its first movement: both are
   refused (`typed_quantity`), naming the item, the quantity on hand and, when there is one, the opening quantity. The way out is explicit, for one item a call: `update_item`
   (it may come with `inventory_tracked: true`) or `PUT /api/accounting/items`, with `clear_typed_quantity` set to the number being cleared.
   Another number than the locked row's is refused, naming the right one, so nobody clears a figure they have not seen. A batch
   (`bulk_upsert_items`, the Sage import) cannot clear. It sets 0, writes no movement and one `audit_log` row (entity `item`: the old number,
   the user, the time) in the same transaction, and is refused for an item with item movements. The user is told to write the number down,
   because it has to be entered again when opening stock can be counted. Clearing sets `current_qty` alone: `opening_qty`, `opening_cost` and
   `opening_date` stay as they are. No create sets tracking and a quantity together: `POST /api/accounting/items` takes no `inventory_tracked`,
   `bulk_upsert_items` takes no quantity, and the database refuses such an INSERT. A bare `current_qty: 0` for a tracked item is refused like any other quantity; an
   untracked item's quantity is typed as before, 0 included. A cancel is never refused for this. No screen clears it yet.
   A quantity sent to the items API (`opening_qty` on POST and PUT, `current_qty` on PUT) is a finite number or its plain decimal text. A blank,
   null or anything else is refused by name and never stored as 0; a field left out is unchanged (none on a new item). Typing over an
   untracked item's `current_qty` when it is not 0 writes one `audit_log` row (the old number, the new one, the user, the time) in the same
   transaction, or the edit fails, so turning tracking off, typing 0 and turning it on again leaves a trace. The same number again writes
   none. No other route sets a quantity: the item tools refuse the fields by name and the Sage import ignores `QuantityOnHand`.
12. A tracked quantity counts receipts only until sales take stock off. Wherever it is shown, or tracking can be switched on, the user reads
   `STOCK_COUNTS_RECEIPTS_ONLY` (`items/stockQuantityNote.ts`, the one copy): the items list, the item, the items API and the MCP tools
   `list_items` and `get_item` (`quantity_note`, there beside `quantity_on_hand`), the goods receipt answer and the `inventory_tracked`
   field of the item tools. `stock_valuation` reports legacy product stock only; no tool text sends a reader there for an item. The Item
   Movement report shows it for every row, because its balance sums receipts. An untracked item does not show it. Drop it in the slice that
   takes sales off.

**What the database holds and what only the service does.** The database (migration 1070) holds: one company per row, append-only rows,
one reversal per movement with the same item, warehouse and quantity and the opposite type, no future date, no negative
`items.current_qty`, no typed quantity replaced (rule 11), no deleted item with stock, and no cancelled receipt with stock still on hand. Only the ledger service holds: the balance per warehouse and per
day, the existence of the source document, and the state of the item and warehouse.

**After a code-only rollback to a release before 1070.** That release cannot cancel a receipt that moved stock (its user reads "Goods
received note not found"; nothing is written; cancel it on the new code). A receipt it takes writes NO stock movement and nothing refuses
it. Once the new code is back, find those receipts with the query in the header of migration 1070. On a PO that is not closed, cancel each
and receive the goods again; a receipt on a live bill needs the bill cancelled first. On a CLOSED PO do not cancel: a closed PO receives
nothing, so the receipt would be lost. That header has the SQL that writes the missing movements instead; it stops when the note names a
deleted item, which is restored first. It also merges a tracked duplicate into an untracked item; the same header
has the query and the repair.

**C1 slices:** (1) migration, ledger service, receipt and cancel; (2) stock documents service and MCP tools; (3) screens and reports.

**Slice 2 starts with opening stock: first a proposal, then the document.** Until it exists, a company with stock on the shelf cannot turn
tracking on without clearing the figure entered on the item (rule 11), and its first counts start at 0. The proposal says how the stored `opening_qty`,
`opening_cost` and `opening_date` are offered as the starting point, for a person to confirm item by item; nothing converts them by itself.
They may be out of date: the number that was cleared is in the audit log, and it can differ. It comes before issues, transfers,
adjustments and stocktakes.

## Phase D — Sage migration

Re-runs are idempotent through `external_ref`. `import_opening_stock` is a separate tool: perpetual mode only, it refuses
in expense mode, and it has a dry run. Sage quantities on hand are never imported as opening stock by the item or PO tools.
