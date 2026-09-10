-- THROWAWAY spike DDL — never merge.
-- A stand-in for the plan's migration 676 (§2.1), built only far enough to
-- measure M6 (batched sealed inserts, WAL bytes, RLS WITH CHECK cost), M10
-- (envelope re-read), M11 (restart/reclaim) and M12 (lease boundary).
--
-- Divergences from §2.1, stated: no `control_audit_jobs.result_check_run_id`
-- column or its four-column result constraint (the spike never publishes a
-- result id), and the intent kind stays 'audit_snapshot' because
-- 'audit_check_run' is not a valid kind until 676 lands.

\set ON_ERROR_STOP on

CREATE TABLE IF NOT EXISTS control_audit_check_results (
  company_id uuid NOT NULL REFERENCES companies(id),
  job_id uuid NOT NULL,
  generation integer NOT NULL,
  lease_id uuid NOT NULL,
  check_id text NOT NULL CHECK (check_id = 'journal_risk_checks'),
  status text NOT NULL CHECK (status IN ('pass','fail','unknown')),
  population_count integer NOT NULL,
  excluded_count integer NOT NULL,
  finding_count integer NOT NULL,
  snapshot_text text NOT NULL,
  capture_xid text NOT NULL,
  captured_at timestamptz NOT NULL,
  protected_header jsonb NOT NULL CHECK (pg_column_size(protected_header) <= 65536),
  PRIMARY KEY (company_id, job_id, generation)
);

CREATE TABLE IF NOT EXISTS control_audit_check_findings (
  company_id uuid NOT NULL REFERENCES companies(id),
  job_id uuid NOT NULL,
  generation integer NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 0 AND 999999),
  finding_key text NOT NULL CHECK (finding_key ~ '^[a-f0-9]{64}$'),
  protected_item jsonb NOT NULL CHECK (pg_column_size(protected_item) <= 65536),
  PRIMARY KEY (company_id, job_id, generation, ordinal),
  UNIQUE (company_id, job_id, generation, finding_key)
);

ALTER TABLE control_audit_check_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_audit_check_results FORCE ROW LEVEL SECURITY;
ALTER TABLE control_audit_check_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE control_audit_check_findings FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT ON control_audit_check_results TO app_user;
GRANT SELECT, INSERT ON control_audit_check_findings TO app_user;
REVOKE UPDATE, DELETE ON control_audit_check_results FROM app_user;
REVOKE UPDATE, DELETE ON control_audit_check_findings FROM app_user;

DROP POLICY IF EXISTS check_findings_read ON control_audit_check_findings;
CREATE POLICY check_findings_read ON control_audit_check_findings FOR SELECT TO app_user
  USING (company_id IN (SELECT company_id FROM company_users WHERE user_id = auth.uid()));

-- The WITH CHECK M6 measures: every insert re-evaluates the live lease.
DROP POLICY IF EXISTS check_findings_insert ON control_audit_check_findings;
CREATE POLICY check_findings_insert ON control_audit_check_findings FOR INSERT TO app_user
  WITH CHECK (EXISTS (
    SELECT 1 FROM control_audit_jobs j
    JOIN control_audit_job_intents i ON i.company_id = j.company_id AND i.id = j.job_id
    WHERE j.company_id = control_audit_check_findings.company_id
      AND j.job_id = control_audit_check_findings.job_id
      AND j.generation = control_audit_check_findings.generation
      AND j.state = 'running'
      AND j.lease_expires_at > clock_timestamp()
      AND i.requester_person_id = auth.uid()
  ));

DROP POLICY IF EXISTS check_results_read ON control_audit_check_results;
CREATE POLICY check_results_read ON control_audit_check_results FOR SELECT TO app_user
  USING (company_id IN (SELECT company_id FROM company_users WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS check_results_insert ON control_audit_check_results;
CREATE POLICY check_results_insert ON control_audit_check_results FOR INSERT TO app_user
  WITH CHECK (EXISTS (
    SELECT 1 FROM control_audit_jobs j
    JOIN control_audit_job_intents i ON i.company_id = j.company_id AND i.id = j.job_id
    WHERE j.company_id = control_audit_check_results.company_id
      AND j.job_id = control_audit_check_results.job_id
      AND j.generation = control_audit_check_results.generation
      AND j.state = 'running'
      AND j.lease_expires_at > clock_timestamp()
      AND i.requester_person_id = auth.uid()
  ));
