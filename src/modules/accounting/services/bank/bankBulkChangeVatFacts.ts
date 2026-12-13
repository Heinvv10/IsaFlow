/**
 * Bank bulk "Change VAT": the facts bankBulkChangeVatEligibility.decideChangeVat decides on, for at most 25 lines,
 * read in a fixed number of queries (no row locks: the reallocation locks and re-checks each line). Every read is
 * scoped to the company; an id that is not this company's line is simply absent from the answer.
 */
import { sql } from '@/lib/neon';
import type { DbRow } from '@/lib/neon';
import { fmtDate } from '@/lib/fmtDate';
import { getPeriodStatusForDate } from '../gl/periodStatusService';
import type { ChangeVatContext, ChangeVatLineFacts } from './bankBulkChangeVatEligibility';

const str = (v: unknown): string | null => (v == null ? null : String(v));

/** Each found line (keyed lower-case id) with its journal, its lines and whether documents are booked on it. */
export async function loadChangeVatFacts(companyId: string, ids: readonly string[]): Promise<Map<string, ChangeVatLineFacts>> {
  const rows = (await sql`
    SELECT bt.id::TEXT AS id, bt.status, bt.feed_state, bt.allocation_type, bt.allocated_entity_name,
           bt.provisional_je_id::TEXT AS provisional_je_id, bt.counterparty_account_id::TEXT AS counterparty_account_id,
           bt.transfer_journal_entry_id::TEXT AS transfer_journal_entry_id, bt.reconciliation_id::TEXT AS reconciliation_id,
           bt.matched_journal_line_id::TEXT AS matched_line_id, bt.transaction_date, bt.amount::float8 AS amount,
           jl.journal_entry_id::TEXT AS journal_id
    FROM bank_transactions bt
    LEFT JOIN gl_journal_lines jl ON jl.id = bt.matched_journal_line_id AND jl.company_id = bt.company_id
    WHERE bt.company_id = ${companyId}::UUID AND bt.id = ANY(${[...ids]}::UUID[])
    ORDER BY bt.id`) as DbRow[];
  const journalIds = [...new Set(rows.map((r) => str(r.journal_id)).filter((v): v is string => v !== null))];
  const journals = journalIds.length === 0 ? [] : (await sql`
    SELECT id::TEXT AS id, entry_date, description, status FROM gl_journal_entries
    WHERE company_id = ${companyId}::UUID AND id = ANY(${journalIds}::UUID[])`) as DbRow[];
  const lines = journalIds.length === 0 ? [] : (await sql`
    SELECT jl.id::TEXT AS id, jl.journal_entry_id::TEXT AS journal_id, jl.gl_account_id::TEXT AS account,
           a.account_subtype, jl.vat_type, jl.cc1_id::TEXT AS cc1, jl.cc2_id::TEXT AS cc2, jl.bu_id::TEXT AS bu
    FROM gl_journal_lines jl
    LEFT JOIN gl_accounts a ON a.id = jl.gl_account_id AND a.company_id = jl.company_id
    WHERE jl.company_id = ${companyId}::UUID AND jl.journal_entry_id = ANY(${journalIds}::UUID[])
    ORDER BY jl.id`) as DbRow[];
  const documents = journalIds.length === 0 ? [] : (await sql`
    SELECT gl_journal_entry_id::TEXT AS journal_id FROM supplier_payments
      WHERE company_id = ${companyId}::UUID AND gl_journal_entry_id = ANY(${journalIds}::UUID[]) AND status <> 'cancelled'
    UNION
    SELECT gl_journal_entry_id::TEXT FROM customer_payments
      WHERE company_id = ${companyId}::UUID AND gl_journal_entry_id = ANY(${journalIds}::UUID[]) AND status <> 'cancelled'
    UNION
    SELECT gl_journal_entry_id::TEXT FROM supplier_payment_batches
      WHERE company_id = ${companyId}::UUID AND gl_journal_entry_id = ANY(${journalIds}::UUID[])`) as DbRow[];
  const withDocuments = new Set(documents.map((d) => String(d.journal_id)));
  const journalById = new Map(journals.map((j) => [String(j.id), j]));

  const out = new Map<string, ChangeVatLineFacts>();
  for (const r of rows) {
    const jid = str(r.journal_id);
    const j = jid ? journalById.get(jid) : undefined;
    out.set(String(r.id).toLowerCase(), {
      id: String(r.id), status: str(r.status), feedState: str(r.feed_state), allocationType: str(r.allocation_type),
      allocatedEntityName: str(r.allocated_entity_name), provisionalJeId: str(r.provisional_je_id),
      counterpartyAccountId: str(r.counterparty_account_id), transferJournalEntryId: str(r.transfer_journal_entry_id),
      reconciliationId: str(r.reconciliation_id), matchedLineId: str(r.matched_line_id),
      transactionDate: fmtDate(r.transaction_date as string | Date), amount: Number(r.amount),
      journal: j && jid ? {
        id: jid, entryDate: fmtDate(j.entry_date as string | Date), description: str(j.description), status: String(j.status),
        hasDocuments: withDocuments.has(jid),
        lines: lines.filter((l) => String(l.journal_id) === jid).map((l) => ({
          lineId: String(l.id), glAccountId: String(l.account), subtype: str(l.account_subtype), vatType: str(l.vat_type),
          cc1Id: str(l.cc1), cc2Id: str(l.cc2), buId: str(l.bu),
        })),
      } : null,
    });
  }
  return out;
}

/** The company's active VAT locks and the fiscal period status of every date the lines carry. */
export async function loadChangeVatContext(companyId: string, dates: readonly string[]): Promise<ChangeVatContext> {
  const locks = (await sql`
    SELECT period_start, period_end FROM vat_period_locks
    WHERE company_id = ${companyId}::UUID AND unlocked_at IS NULL
    ORDER BY period_start`) as DbRow[];
  const periodStatus = new Map<string, string>();
  for (const d of [...new Set(dates)].sort()) periodStatus.set(d, await getPeriodStatusForDate(companyId, d));
  return {
    vatLocks: locks.map((l) => ({
      periodStart: fmtDate(l.period_start as string | Date), periodEnd: fmtDate(l.period_end as string | Date),
    })),
    periodStatus,
  };
}
