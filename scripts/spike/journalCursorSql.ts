/**
 * THROWAWAY spike code — never merge.
 *
 * The cursor SELECT the plan's §2.3 adapter proposes: journalRiskQueries.ts:9-44
 * with the `lines`/`changes` jsonb `facts` subqueries removed (lineCount and
 * changeCount kept), `COUNT(*) OVER()` removed, `LIMIT 10001` removed, and the
 * slab ORDER BY substituted.
 *
 * Divergence from journalRiskQueries.ts, stated explicitly:
 *  - no `assertEffectivePermission` inside (the plan asserts once before the cursor; M5 measures it separately)
 *  - `$1` parameter instead of the `sql` tagged template (a cursor needs a plain client)
 *  - per-row `changes` come from the M3 keyset query, not the inline LATERAL
 */
export const SAST = 'Africa/Johannesburg';

export const ORDER_BY = `ORDER BY ((COALESCE(j.posted_at,j.created_at)) AT TIME ZONE '${SAST}')::date,
  COALESCE(j.posted_by,j.created_by)::text, c.default_currency, j.id`;

/** Body shared by the cursor and by the EXPLAIN runs. */
export function journalCursorSelect(orderBy = ORDER_BY): string {
  return `SELECT j.id,j.entry_date::text AS "accountingDate",COALESCE(j.posted_at,j.created_at)::text AS "actualAt",
  CASE WHEN j.posted_at IS NULL THEN 'created_at' ELSE 'posted_at' END AS "actualBasis",
  COALESCE(j.posted_by,j.created_by)::text AS "personId",c.default_currency AS currency,
  COALESCE(lines.amount,0)::text AS amount,j.reversal_of_id::text AS "reversalOfId",j.reversed_at::text AS "reversedAt",
  event.id::text AS "periodEventId",event.new_version AS "periodEventVersion",
  CASE WHEN event.action IN ('fiscal_period.close','year_closed_period') THEN 'closed'
   WHEN event.action='fiscal_period.lock' THEN 'locked' WHEN event.action='fiscal_period.reopen' THEN 'open' ELSE NULL END AS "periodState",
  COALESCE(changes.count,0)::int AS "changeCount",
  v.version,COALESCE(lines.count,0)::int AS "lineCount",j.fiscal_period_id,
  (j.reversal_of_id IS NULL OR EXISTS(SELECT 1 FROM gl_journal_entries original WHERE original.company_id=j.company_id AND original.id=j.reversal_of_id)) AS "reversalOwned"
 FROM gl_journal_entries j JOIN companies c ON c.id=j.company_id
 LEFT JOIN control_entity_versions v ON v.company_id=j.company_id AND v.entity_type='journal_entry' AND v.entity_id=j.id::text
 LEFT JOIN LATERAL(SELECT SUM(l.debit) AS amount,COUNT(*) AS count
   FROM gl_journal_lines l WHERE l.company_id=j.company_id AND l.journal_entry_id=j.id) lines ON true
 LEFT JOIN LATERAL(SELECT COUNT(*) AS count
   FROM control_change_events n WHERE n.company_id=j.company_id AND n.entity_type='journal_entry' AND n.entity_id=j.id::text
    AND n.action NOT IN ('baseline_observed','journal.post')) changes ON true
 LEFT JOIN LATERAL(SELECT e.id,e.new_version,e.action,e.occurred_at FROM control_change_events e
   JOIN fiscal_periods p ON p.company_id=e.company_id AND p.id::text=e.entity_id
   WHERE e.company_id=j.company_id AND e.entity_type='fiscal_period' AND p.id=j.fiscal_period_id
    AND e.action IN ('fiscal_period.close','fiscal_period.lock','fiscal_period.reopen','year_closed_period')
    AND e.occurred_at<=j.posted_at ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1) event ON true
 WHERE j.company_id=$1::uuid AND j.status='posted'
 ${orderBy}`;
}

/**
 * M3 per-parent child keyset: the §2.3 "changes stream by keyset over
 * control_change_events with the same period-history LATERAL", bounded by
 * maxChildrenPerParent. Keyset is (occurred_at, id) — the sync query's ORDER BY.
 */
export const CHANGE_KEYSET_SQL = `SELECT x.id,x.action,x.new_version,x.occurred_at,x.accounting_date,
   history.id AS "periodEventId",
   CASE WHEN history.action IN ('fiscal_period.close','year_closed_period') THEN 'closed'
    WHEN history.action='fiscal_period.lock' THEN 'locked' WHEN history.action='fiscal_period.reopen' THEN 'open' ELSE NULL END AS "periodState"
  FROM control_change_events x LEFT JOIN LATERAL(SELECT e.id,e.action FROM control_change_events e
   JOIN fiscal_periods p ON p.company_id=e.company_id AND p.id::text=e.entity_id
   WHERE e.company_id=$1::uuid AND e.entity_type='fiscal_period' AND p.id=$4::uuid
    AND e.action IN ('fiscal_period.close','fiscal_period.lock','fiscal_period.reopen','year_closed_period')
    AND e.occurred_at<=x.occurred_at ORDER BY e.occurred_at DESC,e.id DESC LIMIT 1) history ON true
  WHERE x.company_id=$1::uuid AND x.entity_type='journal_entry' AND x.entity_id=$2
   AND x.action NOT IN ('baseline_observed','journal.post')
   AND (x.occurred_at,x.id) > ($5::timestamptz,$6::uuid)
  ORDER BY x.occurred_at,x.id LIMIT $3`;
