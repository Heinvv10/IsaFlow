-- THROWAWAY spike fixture — never merge.
-- Set-based seeding for the T1 measurement spike (plan 2026-09-10-forensic-check-runs.md §3).
--
-- Fixture (a): 100k posted gl_journal_entries, 3-10 lines each, posted_at spread across
-- SAST hours and weekends, 0-20 control_change_events each (including period close/lock),
-- 10 active approval_rules.
-- Fixture (b) lives in seed-invoices.sql.

\set ON_ERROR_STOP on
\timing on

BEGIN;

-- The per-row AFTER trigger that maintains gl_account balances is not under
-- measurement and would dominate seeding; production keeps it.
ALTER TABLE gl_journal_lines DISABLE TRIGGER trg_gl_jl_balance_update;

INSERT INTO companies (id, name, default_currency)
VALUES ('11111111-1111-1111-1111-111111111111', 'Spike Co', 'ZAR')
ON CONFLICT (id) DO NOTHING;

-- ── people ───────────────────────────────────────────────────────────────────
DROP TABLE IF EXISTS spike_people;
CREATE TABLE spike_people AS
SELECT n AS n, ('22222222-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid AS person_id
FROM generate_series(1, 25) n;

INSERT INTO users (id, email, first_name, last_name, role, is_active, status)
SELECT person_id::text, 'spike' || n || '@example.invalid', 'Spike', n::text, 'admin', true, 'active'
FROM spike_people
ON CONFLICT (id) DO NOTHING;

INSERT INTO company_users (company_id, user_id, role)
SELECT '11111111-1111-1111-1111-111111111111', person_id::text, 'admin' FROM spike_people
ON CONFLICT DO NOTHING;

-- ── chart of accounts ────────────────────────────────────────────────────────
INSERT INTO gl_accounts (id, company_id, account_code, account_name, account_type, normal_balance)
SELECT ('33333333-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid,
       '11111111-1111-1111-1111-111111111111',
       (4000 + n)::text, 'Spike account ' || n, 'expense', 'debit'
FROM generate_series(1, 40) n
ON CONFLICT DO NOTHING;

-- ── fiscal periods: 24 monthly periods over 2025-2026 ────────────────────────
INSERT INTO fiscal_periods (id, company_id, period_name, period_number, fiscal_year,
                            start_date, end_date, status)
SELECT ('44444444-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid,
       '11111111-1111-1111-1111-111111111111',
       to_char(DATE '2025-01-01' + (n - 1) * INTERVAL '1 month', 'YYYY-MM'),
       ((n - 1) % 12) + 1,
       2025 + ((n - 1) / 12),
       (DATE '2025-01-01' + (n - 1) * INTERVAL '1 month')::date,
       (DATE '2025-01-01' + n * INTERVAL '1 month' - INTERVAL '1 day')::date,
       CASE WHEN n <= 14 THEN 'closed' ELSE 'open' END
FROM generate_series(1, 24) n
ON CONFLICT DO NOTHING;

-- ── protected evidence rows the change-event FK requires ─────────────────────
-- Production writes one envelope per change event. The spike shares a pool of
-- 1000: the measured queries never read this table, only the FK needs to hold.
INSERT INTO control_protected_evidence (company_id, id, entity_type, entity_id, key_id,
                                        envelope_version, ciphertext)
SELECT '11111111-1111-1111-1111-111111111111',
       ('55555555-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid,
       'journal_entry', n::text, 'current', 1, repeat('a', 200)
FROM generate_series(1, 1000) n
ON CONFLICT DO NOTHING;

-- ── 100k posted journals ─────────────────────────────────────────────────────
-- posted_at is spread deterministically across all 24 SAST hours and all 7
-- weekdays so the analysis hits outside_business_hours / weekend_actual_time.
DROP TABLE IF EXISTS spike_journals;
CREATE TABLE spike_journals AS
SELECT n,
       ('66666666-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid AS id,
       (DATE '2025-01-01' + ((n * 37) % 700) * INTERVAL '1 day')::date AS entry_date,
       ('44444444-0000-0000-0000-' || lpad((((n * 37) % 700) / 30 + 1)::text, 12, '0'))::uuid AS fiscal_period_id,
       ('22222222-0000-0000-0000-' || lpad((((n / 700) % 25) + 1)::text, 12, '0'))::uuid AS person_id,
       -- SAST = UTC+2; subtract 2h so the stored UTC instant lands on the intended SAST hour.
       ((DATE '2025-01-01' + ((n * 37) % 700) * INTERVAL '1 day')
         + ((n * 13) % 24) * INTERVAL '1 hour'
         + ((n * 17) % 60) * INTERVAL '1 minute'
         - INTERVAL '2 hours') AT TIME ZONE 'UTC' AS posted_at,
       (n % 21) AS change_count,
       3 + (n % 8) AS line_count,
       -- amounts: most small, a tail of large ones, so threshold-split groups form
       (100 + (n % 900))::numeric AS line_amount
FROM generate_series(1, 100000) n;

CREATE UNIQUE INDEX ON spike_journals (n);
CREATE UNIQUE INDEX ON spike_journals (id);

INSERT INTO gl_journal_entries (id, company_id, entry_number, entry_date, fiscal_period_id,
                                description, source, status, posted_by, posted_at,
                                created_by, created_at, reversal_of_id)
SELECT j.id, '11111111-1111-1111-1111-111111111111', 'SPK-' || j.n, j.entry_date,
       j.fiscal_period_id, 'spike journal ' || j.n, 'manual', 'posted',
       j.person_id, j.posted_at, j.person_id, j.posted_at,
       NULL
FROM spike_journals j;

-- 2% of journals reverse an earlier one (drives reversal_relation).
UPDATE gl_journal_entries e
SET reversal_of_id = src.id
FROM (SELECT j.id AS tgt, p.id
      FROM spike_journals j
      JOIN spike_journals p ON p.n = j.n - 1
      WHERE j.n % 50 = 0) src
WHERE e.id = src.tgt;

-- ── 3-10 lines per journal (~650k rows) ──────────────────────────────────────
INSERT INTO gl_journal_lines (id, company_id, journal_entry_id, gl_account_id, debit, credit, description)
SELECT gen_random_uuid(), '11111111-1111-1111-1111-111111111111', j.id,
       ('33333333-0000-0000-0000-' || lpad((((j.n + k) % 40) + 1)::text, 12, '0'))::uuid,
       CASE WHEN k % 2 = 0 THEN j.line_amount ELSE 0 END,
       CASE WHEN k % 2 = 0 THEN 0 ELSE j.line_amount END,
       'line ' || k
FROM spike_journals j, LATERAL generate_series(1, j.line_count) k;

-- ── period close / lock / reopen change events ───────────────────────────────
-- Two events per closed period, timestamped before most journal activity so the
-- period-history LATERAL in journalRiskQueries has a row to find.
INSERT INTO control_change_events (company_id, id, person_id, request_id, operation_id, provenance,
                                   entity_type, entity_id, previous_version, new_version, action,
                                   accounting_date, occurred_at, protected_evidence_id)
SELECT '11111111-1111-1111-1111-111111111111', gen_random_uuid(),
       '22222222-0000-0000-0000-000000000001', gen_random_uuid(), gen_random_uuid(), 'human',
       'fiscal_period', p.id::text,
       CASE WHEN v = 1 THEN NULL ELSE v - 1 END, v,
       CASE WHEN v = 1 THEN 'fiscal_period.close' ELSE 'fiscal_period.lock' END,
       p.end_date,
       (p.end_date + INTERVAL '5 days' + v * INTERVAL '1 hour') AT TIME ZONE 'UTC',
       '55555555-0000-0000-0000-000000000001'
FROM fiscal_periods p, generate_series(1, 2) v
WHERE p.company_id = '11111111-1111-1111-1111-111111111111' AND p.status = 'closed';

-- ── 0-20 journal change events each (~1M rows) ───────────────────────────────
INSERT INTO control_change_events (company_id, id, person_id, request_id, operation_id, provenance,
                                   entity_type, entity_id, previous_version, new_version, action,
                                   accounting_date, occurred_at, protected_evidence_id)
SELECT '11111111-1111-1111-1111-111111111111', gen_random_uuid(),
       j.person_id::text, gen_random_uuid(), gen_random_uuid(), 'human',
       'journal_entry', j.id::text,
       CASE WHEN v = 1 THEN NULL ELSE v - 1 END, v,
       CASE WHEN v % 4 = 0 THEN 'journal.reverse' ELSE 'journal.amend' END,
       j.entry_date,
       j.posted_at + v * INTERVAL '3 hours',
       ('55555555-0000-0000-0000-' || lpad(((j.n % 1000) + 1)::text, 12, '0'))::uuid
FROM spike_journals j, LATERAL generate_series(1, j.change_count) v
WHERE j.change_count > 0;

-- ── control_entity_versions (LEFT JOIN v in journalRiskQueries) ──────────────
INSERT INTO control_entity_versions (company_id, entity_type, entity_id, version, material_hash)
SELECT '11111111-1111-1111-1111-111111111111', 'journal_entry', j.id::text,
       GREATEST(j.change_count, 1), md5(j.id::text)
FROM spike_journals j
ON CONFLICT DO NOTHING;

-- ── 10 active approval rules for journal_entry ───────────────────────────────
INSERT INTO approval_rules (id, company_id, name, document_type, condition_field,
                            condition_operator, condition_value, approver_role, is_active,
                            control_version, aggregate_window_days, aggregate_by)
SELECT ('77777777-0000-0000-0000-' || lpad(n::text, 12, '0'))::uuid,
       '11111111-1111-1111-1111-111111111111', 'Spike rule ' || n, 'journal_entry',
       CASE WHEN n % 2 = 0 THEN 'amount' ELSE 'total' END,
       CASE WHEN n % 2 = 0 THEN 'greater_than' ELSE 'greater_equal' END,
       (500 * n)::numeric, 'admin', true, 1, NULL, NULL
FROM generate_series(1, 10) n
ON CONFLICT DO NOTHING;

ALTER TABLE gl_journal_lines ENABLE TRIGGER trg_gl_jl_balance_update;

COMMIT;

ANALYZE gl_journal_entries;
ANALYZE gl_journal_lines;
ANALYZE control_change_events;
ANALYZE control_entity_versions;
ANALYZE fiscal_periods;
ANALYZE approval_rules;
