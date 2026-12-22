/**
 * Which approval document types approval_request_decide (migration 1065) refuses to an approver whose id is not
 * UUID-shaped, derived from the code instead of trusted. A type belongs on the list when its author list reads a column
 *  (a) that is still uuid,
 *  (b) that a writer in this tree fills with an id picked by the SHAPE of the caller's id (`resolveUserUuid` and kin), or
 *  (c) that the previous release (AAb part 1), which runs on the same schema, fills that way.
 * Red when a new such writer appears for a type that is not on the list, or when the list and the census disagree.
 *
 * When this fails on your change: record the caller's own id (the AP/AR columns are TEXT). If the column cannot hold it,
 * add the document type to the list in approval_request_decide, in a new migration.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { authorColumns, refusedTypes, UUID_AUTHOR_COLUMNS } from './approvalMakerIds';

/** An id chosen by the shape of a user's id: the helpers by name, their fallback read, or an inline uuid test of a user id. */
const STAND_IN = /resolveUserUuid\(|resolveCompanyActor\(|FROM users\s+WHERE id(?:::text)? ~|uuid\w*(?:\.test)?\((?:\w+\.)*\w*(?:user_?id|user\.id|author|actor|actorId|createdBy|editedBy|uploadedBy|preparer)\)/gi;
const GREP = 'resolveUserUuid|resolveCompanyActor|uuid|FROM users';

/**
 * Every file that does so, the number of places, and the author tables those ids reach. `[]`: none (the reason beside it).
 * A new place in a listed file changes its count, so it is looked at too.
 */
const STAND_INS: Record<string, [uses: number, authorTables: string[]]> = {
  'src/modules/accounting/services/gl/journalEntryCrudService.ts': [4, ['gl_journal_entries']], // the helper, and createJournalEntry
  'src/modules/accounting/services/reports/vatAdjustmentService.ts': [1, ['gl_journal_entries']],
  'src/modules/accounting/services/reports/vatSubmissionService.ts': [1, ['gl_journal_entries']],
  'src/modules/accounting/services/ar/gatewayInvoiceReceiptService.ts': [3, ['gl_journal_entries']], // the receipt's journal
  'src/modules/accounting/services/ar/customerInvoiceGlPosting.ts': [1, ['gl_journal_entries']], // posted_by of the invoice's journal
  'src/modules/accounting/services/gl/journalEntryPostService.ts': [1, []], // posted_by only
  'src/lib/mcp/tools/dimensionDefaultsTools.ts': [1, []], // supplier_dimension_defaults, no approval
  'src/modules/accounting/services/bank/bankTxAttachmentService.ts': [1, []], // an attachment's uploader
  'src/modules/accounting/services/payroll/payrollPreparerGuard.ts': [1, []], // refuses the preparer, substitutes nobody
  'src/modules/admin/services/deletedUserInvitations.ts': [1, []], // whether a login exists
  'src/modules/admin/services/adminPasswordResetService.ts': [1, []], // refuses the reset, substitutes nobody
};

/** (c): the previous release's own writers (95a60d9847), a fixed fact: they wrote supplier_payments.created_by. */
const PREVIOUS_RELEASE: Record<string, string[]> = {
  'ap/provisionalInvoiceSettlement.ts': ['supplier_payments'],
  'ap/supplierAutoAllocate.ts': ['supplier_payments'],
  'ap/supplierBankPaymentService.ts': ['supplier_payments'],
  'ap/supplierRefundDocument.ts': ['supplier_payments'],
  'gl/journalEntryCrudService.ts': ['gl_journal_entries'],
};

const columns = authorColumns();
const AUTHOR_TABLES = new Set([...columns.values()].flat().map((c) => c.split('.')[0]!));
const typesOfTable = (table: string) => [...columns].filter(([, cs]) => cs.some((c) => c.startsWith(`${table}.`))).map(([t]) => t);
const typesOfColumn = (column: string) => [...columns].filter(([, cs]) => cs.includes(column)).map(([t]) => t);

const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '').replace(/ -- .*$/gm, '');
const uses = (source: string): number => [...code(source).matchAll(STAND_IN)].length;
/** The author tables a source inserts into itself. */
const inserts = (source: string): string[] => [...new Set([...code(source).matchAll(/INSERT INTO (?:public\.)?(\w+)/g)].map((m) => m[1]!))]
  .filter((t) => AUTHOR_TABLES.has(t));

const found = Object.fromEntries(execFileSync('git', ['grep', '-liE', GREP, '--', 'src/*.ts', 'src/*.tsx', 'pages/*.ts', 'pages/*.tsx'],
  { encoding: 'utf8' }).split('\n').filter(Boolean)
  .map((file) => [file, readFileSync(file, 'utf8')] as const)
  .filter(([, source]) => uses(source) > 0));

describe('approver id shape: the refused document types match the census', () => {
  it('reads the author columns of every document type', () => {
    expect([...columns.keys()].sort()).toEqual(['customer_credit_note', 'customer_invoice', 'manual_journal', 'pay_run', 'payment_batch',
      'supplier_credit_note', 'supplier_invoice', 'supplier_payment']);
    for (const [type, cs] of columns) expect(cs, type).not.toEqual([]);
    expect(columns.get('pay_run')).toEqual(['payroll_run_headers.prepared_by']);
    expect(columns.get('payment_batch')).toEqual(expect.arrayContaining(['supplier_payment_batches.created_by', 'supplier_payments.created_by',
      'supplier_invoices.created_by', 'suppliers.bank_details_setters', 'gl_accounts.bank_details_setters']));
  });

  it('every place that picks an id by the shape of a user id is listed, with the author tables it reaches', () => {
    expect(Object.fromEntries(Object.entries(found).map(([f, s]) => [f, uses(s)])))
      .toEqual(Object.fromEntries(Object.entries(STAND_INS).map(([f, [n]]) => [f, n])));
    for (const [file, source] of Object.entries(found)) {
      expect(inserts(source).filter((t) => !STAND_INS[file]![1].includes(t)), `${file} writes an author table its row does not name`).toEqual([]);
    }
  });

  it('the refused types are exactly the types those columns and writers reach', () => {
    const reached = new Set([
      ...UUID_AUTHOR_COLUMNS.flatMap(typesOfColumn),
      ...Object.values(STAND_INS).flatMap(([, tables]) => tables).flatMap(typesOfTable),
      ...Object.values(PREVIOUS_RELEASE).flat().flatMap(typesOfTable),
    ]);
    expect(refusedTypes()).toEqual([...reached].sort());
  });

  it('the detector sees each spelling, and not a document id', () => {
    for (const s of ['const by = await resolveUserUuid(userId);', "sql`SELECT id FROM users WHERE id::TEXT ~ '^[0-9a-f]{8}-' LIMIT 1`",
      'if (uuidPattern.test(userId)) {', 'UUID_RE.test(ctx.userId) ? ctx.userId : null', 'isUuid(req.user.id) ? req.user.id : OWNER']) {
      expect(uses(s), s).toBe(1);
    }
    for (const s of ['UUID_RE.test(documentId)', '// resolveUserUuid(userId) was here', '${userId}::UUID']) expect(uses(s), s).toBe(0);
    expect(inserts('sql`INSERT INTO supplier_invoices (id)`')).toEqual(['supplier_invoices']);
  });
});
