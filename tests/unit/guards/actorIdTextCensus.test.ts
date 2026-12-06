/**
 * Wave 6 HYa: actor ids on the payroll, SARS and tax tables are bound as text.
 *
 * users.id is varchar and a user id need not be UUID-shaped, but these tables' `*_by` columns are uuid until HYb turns
 * them to TEXT (999w). Code that tolerates both writes `${userId}` (an untyped parameter: Postgres takes the column's type)
 * and compares `col::text = ${userId}`; `${userId}::uuid` fails for a non-UUID id today and keeps failing after HYb.
 *
 * The census, by table: every tracked src/ or pages/ file whose code (comments removed) names one of the tables, and
 * every line in it that names an actor column, is pinned below with its exact text (a moved or changed line fails
 * here and is re-read, the census-regex lesson). Multi-line VALUES binds, whose line does not name the column, are
 * pinned in VALUE_BINDS. No such line casts an actor value to uuid, apart from the reasoned exemption.
 * The behaviour is proved in tests/integration/hya-actor-ids-text.int.test.ts. Reads `git ls-files`.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  AP_AR_CAST_CLEAN, AP_AR_CAST_SPELLINGS, AP_AR_COLUMN, AP_AR_SITES, AP_AR_TABLE, AP_AR_UUID_AUTHOR_EXEMPT, AP_AR_VALUE_BINDS, apArCastHits, apArCasts, isValuesBindLine,
} from './apArCensusData';
type Rec = Record<string, Record<number, string>>;

const ROOT = resolve(__dirname, '../../..');
const S = 'src/modules/accounting/services/';
const TABLE = /\b(payroll_run_headers|payroll_leave_requests|payroll_external_imports|sars_submissions|sars_efiling_events|sars_source_codes|tax_directives|tax_directive_payments|uif_declarations|vat_returns|vat_adjustments)\b/;
const COLUMN = /\b(approved_by|cancelled_by|created_by|imported_by|prepared_by|requested_by|submitted_by|paid_by)\b/;
/** An actor column cast to uuid, or `col = ${…}::uuid` on an actor column. */
const ACTOR_UUID_CAST = [
  /\b(approved_by|cancelled_by|created_by|imported_by|prepared_by|requested_by|submitted_by|paid_by)\s*::\s*uuid\b/i,
  /\b(approved_by|cancelled_by|created_by|imported_by|prepared_by|requested_by|submitted_by|paid_by)\s*=\s*\$\{[^}]*\}\s*::\s*uuid\b/i,
];
/**
 * Fail closed: in those files every `${…}::uuid` bind is refused unless its expression is listed here, verbatim, as
 * a non-actor id (a company, run, employee, directive, document, journal… row id). A new bind, whatever its name,
 * fails until it is added here or bound as text.
 */
const NON_ACTOR_UUID_BINDS: ReadonlySet<string> = new Set([
  // company
  'companyId', 'ctx.companyId', 'evt.companyId', 'opts.companyId', 'companyIds',
  // payroll runs, employees, leave
  'runId', 'opts.runId', 'scope.runId', 'excludeRunId', 'runIds', 'employeeId', 'employeeIds', 'input.employeeId', 'ins.employeeId',
  'scope.employeeId', 'filters.employeeId ?? null', 'movedEnd', 'input.leaveTypeId', 'importId',
  // tax directives, UIF, SARS submissions
  'directiveId', 'directive.id', 'l.directiveId', 'filter.directiveId ?? null', 'onlyStandalone', 'standaloneIds',
  'undone', 'declarationId', 'submissionId', 'evt.submissionId', 'String(open[0].id)',
  // journals, documents, generic row ids
  'journalId', 'journalEntryId', 'gate.replaces.journalEntryId', 'live.map((h) => String(h.journal_entry_id))',
  'entry.id', 'je.id', 'documentId', 'invoiceId', 'rootId', 'id', 'ids', 'l.id', 'p.id', 'prior.id', 'mapped',
  // wave 6 BF: salary bank files, the paying GL account, the file's employees
  'fileId', 'holder.account.id', 'pay.employeeIds',
  // wave 7 GC2: the creditor journal a confirm posts, the creditor lines' employees and orders
  'creditorJournalId', 'c.employeeIds', 'c.orderIds', 'String(run.journal_entry_id)',
  // wave 6 GA: garnishee orders, their payable account, a run's deductions
  'orderId', 'payable.id', 'rows.map((r) => r.orderId)', 'rows.map((r) => r.employeeId)',
  // wave 6 EFa: a tax return version's row id
  'v.id',
  // wave 6 FQc: a payroll component (the frequency refusal; also wave 6 PSP's pspComponentGuard) and the run whose payslip year to date is read
  'componentId', 'run.id', 'run.runId ?? null',
  // wave 6 OC: the month's regular run, the bonus components, the new off-cycle run and its employees
  'regularId', 'componentIds', 'String(run.id)', 'e.employeeId', 'e.componentId ?? null',
  // wave 6 VR: the VAT201 version a settlement is posted against
  'basis.version.id', 'version.id',
  // entity-change log cursors
  'opts.before ?? null', 'opts.changeId ?? null', 'opts.entityId ?? null', 'window.excludeId ?? null',
]);
/** Non-actor uuid binds allowed in ONE file only (review L-b of 87708dc593): a generic name stays an actor suspect elsewhere. */
const NON_ACTOR_UUID_BINDS_IN_FILE: Readonly<Record<string, ReadonlySet<string>>> = {
  // wave 6 OC (review L3 of 819c2861c0): the pending approval request cancel locks and re-reads
  'src/modules/accounting/services/payroll/payrollOffCycleCancel.ts': new Set(['requestId']),
};
const unlistedUuidBinds = (line: string, file?: string) => [...line.matchAll(/\$\{([^}]*)\}\s*::\s*uuid\b/gi)]
  .map((m) => m[1]!.trim())
  .filter((expr) => !NON_ACTOR_UUID_BINDS.has(expr) && !(file && NON_ACTOR_UUID_BINDS_IN_FILE[file]?.has(expr)));

/** file -> line -> exact trimmed text of every actor-column line in a file that names one of the tables. */
const SITES: Readonly<Record<string, Readonly<Record<number, string>>>> = {
  [`${S}core/payRunApproverGuard.ts`]: {
    100: 'id: string; requested_by: string; required_role: string | null; rule_role: string | null; authors: string[];',
    104: '`SELECT ar.id::TEXT AS id, ar.requested_by::TEXT AS requested_by, ar.required_role, rl.approver_role AS rule_role,',
    105: 'array_remove(ARRAY[h.prepared_by::TEXT] || COALESCE(ar.content_authors::TEXT[], \'{}\'::TEXT[]), NULL) AS authors',
    133: 'const requester = request.requested_by.toLowerCase();',
  },
  [`${S}gl/approvalDocuments.ts`]: { 171: 'AND prepared_by IS NOT NULL AND approval_plan_hash IS NOT NULL' },
  [`${S}payroll/payRunDecision.ts`]: {
    52: 'SELECT approved_plan_hash, prepared_by::text AS prepared_by, approval_grandfathered_at',
    59: 'const preparedBy = header.prepared_by == null ? null : String(header.prepared_by);',
  },
  [`${S}payroll/payrollApprovalService.ts`]: { 162: 'approved_by = ${approvedBy},' },
  [`${S}payroll/payrollExternalImportService.ts`]: { 59: 'payslip_count, components_present, created_by)' },
  // Wave 6 GA: payroll_garnishee_orders.created_by is TEXT, restamped by its trigger from the session user (999z).
  [`${S}payroll/payrollGarnisheeOrders.ts`]: { 141: 'payable_account_id, created_by' },
  [`${S}payroll/payrollLeaveService.ts`]: { 268: 'approved_by = ${update.approvedBy ?? null},' },
  [`${S}payroll/payrollRunDirectiveClaim.ts`]: { 177: 'company_id, tax_directive_id, payment_date, gross_amount, paye_amount, net_amount, payroll_run_id, created_by' },
  [`${S}payroll/payrollRunCreatePeriod.ts`]: { 83: 'company_id, period_month, period_year, created_by, pay_frequency, run_kind, period_start, period_end, run_date' },
  [`${S}payroll/payrollRunHeaders.ts`]: {
    148: 'company_id, period_month, period_year, created_by, pay_frequency, run_kind, period_start, period_end',
    // Wave 6 OC: the canceller's name, read as text through the company's member view (cancelled_by is TEXT, 999w/999f).
    167: 'SELECT h.*, CASE WHEN h.cancelled_by IS NULL THEN NULL',
    168: 'ELSE public.approval_company_member_name(h.company_id, h.cancelled_by::text) END AS cancelled_by_name,',
    // Wave 7 MP: the marker's name, paid_by read as text through to_jsonb (TEXT since 1053).
    170: "CASE WHEN to_jsonb(h) ->> 'paid_by' IS NULL THEN NULL",
    171: "ELSE public.approval_company_member_name(h.company_id, to_jsonb(h) ->> 'paid_by') END AS paid_by_name",
  },
  // Wave 6 OC: Cancel run stamps who cancelled it, an untyped bind (TEXT column).
  [`${S}payroll/payrollOffCycleCancel.ts`]: { 83: 'cancelled_by = ${userId}, cancelled_at = now()' },
  // Wave 6 OC: an off-cycle run's header and its employees (payroll_off_cycle_employees.created_by is TEXT, 999x).
  [`${S}payroll/payrollOffCycleRun.ts`]: {
    198: 'company_id, period_month, period_year, created_by, pay_frequency, run_kind, off_cycle_reason, period_start, period_end, run_date',
    209: 'INSERT INTO payroll_off_cycle_employees (company_id, run_id, employee_id, component_id, amount, created_by)',
  },
  [`${S}payroll/payrollRunLock.ts`]: { 239: 'prepared_by     = ${preparedBy},' },
  // Wave 7 MP (1053): payroll_run_headers.paid_by is TEXT; the marker's id is bound as text, never cast.
  [`${S}payroll/payrollRunMarkPaid.ts`]: {
    83: "SET status = 'paid', paid_by = ${actor.userId}, paid_reference = ${evidence.reference}, paid_on = ${evidence.paidOn}::date,",
    86: 'RETURNING paid_at, paid_by, paid_reference, paid_on::text AS paid_on',
    109: 'paidBy: written.paid_by == null ? null : String(written.paid_by),',
  },
  // The IRP5 lump sum's payer (a tax directive payment's paid_by), an output key: not a header column.
  ['src/lib/mcp/tools/payrollSars.ts']: { 201: 'amount: l.amount, paye: l.paye, paye_code: l.payeCode, paid_by: l.paidBy,' },
  [`${S}payroll/payrollRunReopen.ts`]: { 139: 'approved_by = NULL,          -- no longer approved; lines_confirmed_at stays (migration 718)' },
  // Wave 6 BF: payroll_bank_files.created_by is TEXT, restamped by its trigger from the session user (999h).
  [`${S}payroll/payrollBankFileService.ts`]: {
    133: 'INSERT INTO payroll_bank_files (company_id, run_id, format, layout, sha256, line_count, total_cents, action_date, run_approved_at, created_by)',
  },
  [`${S}payroll/taxDirectiveApprover.ts`]: {
    32: 'SELECT requested_by::text AS requested_by, approvers_at_create FROM tax_directives WHERE company_id = ${companyId}::uuid AND id = ${id}::uuid',
    34: 'const creator = row?.requested_by == null ? null : String(row.requested_by).toLowerCase();',
  },
  [`${S}payroll/taxDirectivePaymentService.ts`]: {
    94: 'createdBy: r.created_by != null ? String(r.created_by) : null,',
    210: 'bank_account_id, created_by',
  },
  [`${S}payroll/taxDirectiveService.ts`]: {
    91: 'effective_date, issued_date, expiry_date, status, sars_reference, notes, requested_by, approvers_at_create',
    196: 'approved_by = COALESCE(${approvedByUserId ?? null}, approved_by),',
  },
  [`${S}payroll/uifDeclarationService.ts`]: {
    94: 'submittedBy: r.submitted_by ? String(r.submitted_by) : null,',
    236: 'status, submitted_by, updated_at',
    289: 'submitted_by = ${submittedByUserId},',
  },
  [`${S}reports/sarsComplianceService.ts`]: {
    49: 'submittedBy: row.submitted_by ? String(row.submitted_by) : null,',
    129: 'submitted_by = ${userId}, updated_at = NOW()',
    133: 'INSERT INTO sars_submissions (company_id, form_type, period_start, period_end, status, form_data, submitted_by)',
    221: 'submitted_by = ${actorUserId},',
  },
  [`${S}reports/sarsEfilingRepo.ts`]: {
    81: 'submitted_by = ${userId},',
    165: 'submitted_by = COALESCE(submitted_by, (SELECT i.created_by FROM sars_efiling_events i',
    217: '(company_id, submission_id, event_type, efiling_status, http_status, correlation_id, detail, message, created_by)',
    253: '(company_id, submission_id, event_type, efiling_status, http_status, correlation_id, detail, message, created_by)',
  },
  [`${S}reports/sarsSubmissionCoverage.ts`]: { 93: 'public.approval_company_member_name(company_id, submitted_by::TEXT) AS submitted_by_name' },
  [`${S}reports/taxDirectiveReportsService.ts`]: {
    33: 'requested_by: string | null;',
    34: 'approved_by: string | null;',
  },
  [`${S}reports/vatReturnsList.ts`]: {
    58: 'submittedBy:    row.submitted_by ? String(row.submitted_by) : undefined,',
  },
  [`${S}reports/vatSubmissionService.ts`]: {
    213: 'sars_reference, submitted_by, journal_entry_id,',
  },
  // Wave 6 HYb: vat_adjustments and sars_source_codes are on 999w's list too (the information_schema query finds them).
  [`${S}reports/vatAdjustmentService.ts`]: {
    60: 'company_id, adjustment_date, vat_period, adjustment_type, amount, reason, created_by',
    183: "SET status = 'approved', approved_by = ${userId}, approved_at = NOW(),",
    215: 'approvedBy: row.approved_by ? String(row.approved_by) : undefined,',
    217: 'createdBy: String(row.created_by),',
  },
  ['src/modules/admin/services/sarsCodesAdminService.ts']: {
    134: 'source_document, source_url, official_excerpt, brs_version, imported_by',
    153: 'imported_by = EXCLUDED.imported_by',
  },
};

/** The VALUES line that binds the actor of a multi-line INSERT pinned above (the column is named on another line). */
const VALUE_BINDS: Readonly<Record<string, Readonly<Record<number, string>>>> = {
  [`${S}payroll/payrollExternalImportService.ts`]: { 63: '${JSON.stringify(input.componentsPresent)}::jsonb, ${input.createdBy})' },
  [`${S}payroll/payrollOffCycleRun.ts`]: {
    200: "${companyId}::uuid, ${period.month}, ${period.year}, ${createdBy}, 'monthly', 'off_cycle', ${reason},",
    210: 'VALUES (${companyId}::uuid, ${String(run.id)}::uuid, ${e.employeeId}::uuid, ${e.componentId ?? null}::uuid, ${e.amount == null ? null : Math.round(e.amount * 100) / 100}, ${createdBy})',
  },
  [`${S}payroll/payrollGarnisheeOrders.ts`]: { 144: '${f.totalDebt}, ${f.startDate}::date, ${f.endDate}::date, ${f.priority}, ${payable.id}::uuid, ${actor.userId}' },
  [`${S}payroll/payrollRunDirectiveClaim.ts`]: { 181: '${l.gross}, ${l.paye}, ${Math.round((l.gross - l.paye) * 100) / 100}, h.id, ${userId}' },
  [`${S}payroll/payrollRunHeaders.ts`]: { 151: "${companyId}::uuid, ${period.month}, ${period.year}, ${createdBy ?? null}, 'monthly', 'regular'," },
  [`${S}payroll/taxDirectivePaymentService.ts`]: { 214: '${bankAccountId}, ${userId}' },
  [`${S}payroll/taxDirectiveService.ts`]: { 108: '${requestedByUserId},' },
  [`${S}payroll/uifDeclarationService.ts`]: { 241: "'draft', ${generatedByUserId}, NOW()" },
  [`${S}reports/sarsComplianceService.ts`]: {
    134: "VALUES (${companyId}::UUID, ${formType}, ${periodStart}, ${periodEnd}, 'draft', ${JSON.stringify(formData)}::jsonb, ${userId})",
  },
  [`${S}reports/sarsEfilingRepo.ts`]: {
    220: 'evt.correlationId ?? null, JSON.stringify(evt.detail ?? {}), evt.message ?? null, evt.createdBy ?? null],',
    257: '${JSON.stringify(evt.detail ?? {})}::jsonb, ${evt.message ?? null}, ${evt.createdBy ?? null}',
  },
  // Wave 6 HYb review L1: the real user id into the TEXT column, not resolveUserUuid's stand-in.
  [`${S}reports/vatSubmissionService.ts`]: { 224: "${userId}, -- TEXT since 999w (HYb): the real user id, not resolveUserUuid's stand-in" },
  [`${S}reports/vatAdjustmentService.ts`]: { 63: '${input.adjustmentType}, ${input.amount}, ${input.reason}, ${userId}' },
  ['src/modules/admin/services/sarsCodesAdminService.ts']: {
    138: '${r.sourceDocument}, ${r.sourceUrl}, ${r.officialExcerpt}, ${opts.brsVersion}, ${opts.importedBy}',
  },
};

/** file:line -> why an actor value is still cast to uuid there. */
const UUID_CAST_EXEMPT: Readonly<Record<string, string>> = {
  // None since HYb review L1: vatSubmissionService binds vat_returns.submitted_by as the real user id.
};

function code(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1')
    .replace(/(^|\n)\s*--[^\n]*/g, '$1');
}
function trackedFiles(): string[] {
  return execFileSync('git', ['ls-files', '--', 'src', 'pages'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n').filter((f) => /\.tsx?$/.test(f));
}
const lines = (f: string) => readFileSync(resolve(ROOT, f), 'utf8').split('\n');
const castsActorToUuid = (line: string, file?: string) => ACTOR_UUID_CAST.some((re) => re.test(line)) || unlistedUuidBinds(line, file).length > 0;

describe('actor ids on the payroll, SARS and tax tables are bound as text (HYa census)', () => {
  const found: Record<string, Record<number, string>> = {};
  const castLines: string[] = [];
  for (const f of trackedFiles()) {
    const stripped = code(readFileSync(resolve(ROOT, f), 'utf8'));
    if (!TABLE.test(stripped)) continue;
    stripped.split('\n').forEach((l, i) => {
      if (COLUMN.test(l)) (found[f] ??= {})[i + 1] = l.trim();
      if (castsActorToUuid(l, f)) castLines.push(`${f}:${i + 1}`);
    });
  }

  it('every actor-column line in a file that names one of the tables is pinned, with its exact text', () => {
    expect(found).toEqual(SITES);
  });

  it('every pinned multi-line VALUES bind is still on its line', () => {
    const actual = Object.fromEntries(Object.entries(VALUE_BINDS).map(([f, pins]) =>
      [f, Object.fromEntries(Object.keys(pins).map((n) => [n, lines(f)[Number(n) - 1]?.trim()]))]));
    expect(actual).toEqual(VALUE_BINDS);
  });

  it('no actor value is cast to uuid in those files, apart from the reasoned exemption', () => {
    expect(castLines.filter((at) => !(at in UUID_CAST_EXEMPT))).toEqual([]);
    expect(Object.keys(UUID_CAST_EXEMPT).filter((at) => !castLines.includes(at))).toEqual([]);
  });

  it('the cast patterns see what they are for (not dead)', () => {
    expect(castsActorToUuid('approved_by = ${approvedBy}::uuid,')).toBe(true);
    expect(castsActorToUuid("'draft', ${generatedByUserId}::uuid, NOW()")).toBe(true);
    expect(castsActorToUuid('SELECT i.created_by::UUID FROM sars_efiling_events i')).toBe(true);
    expect(castsActorToUuid('approved_by = ${x}::uuid')).toBe(true);
    expect(castsActorToUuid('VALUES (${companyId}::uuid, ${actor}::uuid)')).toBe(true);
    expect(castsActorToUuid('VALUES (${companyId}::uuid, ${runId}::uuid, ${actor})')).toBe(false);
    expect(castsActorToUuid('WHERE company_id = ${companyId}::uuid AND id = ${id}::uuid')).toBe(false);
    // A file-scoped non-actor bind is allowed in its file only.
    expect(castsActorToUuid('WHERE id = ${requestId}::uuid', 'src/modules/accounting/services/payroll/payrollOffCycleCancel.ts')).toBe(false);
    expect(castsActorToUuid('WHERE id = ${requestId}::uuid', 'src/modules/accounting/services/payroll/payrollOffCycleRun.ts')).toBe(true);
    expect(castsActorToUuid('WHERE id = ${requestId}::uuid')).toBe(true);
    expect(castsActorToUuid('prepared_by::text AS prepared_by')).toBe(false);
    expect(TABLE.test(code('// payroll_run_headers in a comment only'))).toBe(false);
  });
});

describe('payroll_employees.tax_directive_number is dead (HYa marked it deprecated in 999b; migration 1055 drops it)', () => {
  // The change-log mask stays for good: entity_change rows written before the drop keep the key in before/after.
  it('nothing outside the migrations, the change-log masking list (and its test) and this file names it', () => {
    const named = execFileSync('git', ['ls-files', '--', 'src', 'pages', 'scripts', 'tests'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n').filter((f) => /\.(tsx?|mjs|js|sql)$/.test(f) && !f.startsWith('scripts/migrations/')
        && f !== 'tests/unit/guards/actorIdTextCensus.test.ts' && f !== 'tests/integration/w7-mh-employee-column-drop.int.test.ts'
        && f !== 'tests/integration/w7-mh-1055-drop-guards.int.test.ts')
      .flatMap((f) => lines(f).flatMap((l, i) => (/\btax_directive_number\b/.test(l) ? [`${f}:${i + 1}`] : [])));
    expect(named).toEqual([
      `${S}core/entityChanges/entityChangeMasking.ts:18`,
      'tests/integration/hya-sars-one-open-draft.int.test.ts:21', // the 999b replay re-adds it in a rolled-back tx
      'tests/integration/hya-sars-one-open-draft.int.test.ts:23',
      'tests/unit/services/core/entityChangeTypes.test.ts:117',
    ]);
  });
});

/** Wave 7 AAa (W20 part 1): the ten AP/AR tables' actor columns are uuid until AAb; the code binds the actor untyped, so AAb needs no code change. */
describe('actor ids on the AP/AR tables are bound as text (AAa census)', () => {
  const found: Rec = {}, casts: Rec = {}, values: Rec = {};
  for (const f of trackedFiles()) {
    const stripped = code(readFileSync(resolve(ROOT, f), 'utf8'));
    if (!AP_AR_TABLE.test(stripped) || !AP_AR_COLUMN.test(stripped)) continue; // files that write an actor column
    for (const at of apArCastHits(stripped, f)) { const n = stripped.slice(0, at).split('\n').length; (casts[f] ??= {})[n] = stripped.split('\n')[n - 1]!.trim(); }
    stripped.split('\n').forEach((l, i) => {
      if (AP_AR_COLUMN.test(l)) (found[f] ??= {})[i + 1] = l.trim();
      if (isValuesBindLine(l)) (values[f] ??= {})[i + 1] = l.trim();
    });
  }

  it('every actor-column line in those files is pinned, with its exact text', () => {
    expect(found).toEqual(AP_AR_SITES);
  });

  it('every VALUES line that binds an actor on a line not naming the column is pinned', () => {
    expect(values).toEqual(AP_AR_VALUE_BINDS);
  });

  it('every uuid cast in those files is a listed non-actor id or a pinned author array', () => {
    expect(casts).toEqual(AP_AR_UUID_AUTHOR_EXEMPT);
  });

  it.each(AP_AR_CAST_SPELLINGS)('the cast patterns see %s', (line) => {
    expect(apArCasts(line).length).toBeGreaterThan(0);
  });

  it.each(AP_AR_CAST_CLEAN)('the cast patterns pass %s', (line) => {
    expect(apArCasts(line)).toEqual([]);
  });
});
