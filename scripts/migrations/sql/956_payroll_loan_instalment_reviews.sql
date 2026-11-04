-- 956: Bind blocked-loan reviews to the exact calculation and carry-forward row.

CREATE TABLE IF NOT EXISTS payroll_loan_instalment_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  run_id UUID NOT NULL REFERENCES payroll_run_headers(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES payroll_employees(id) ON DELETE CASCADE,
  loan_id UUID NOT NULL REFERENCES payroll_loans(id) ON DELETE CASCADE,
  schedule_row_id UUID NOT NULL REFERENCES payroll_loan_schedule(id) ON DELETE CASCADE,
  loan_number TEXT NOT NULL,
  installment NUMERIC(14,2) NOT NULL,
  interest NUMERIC(14,2) NOT NULL,
  principal NUMERIC(14,2) NOT NULL,
  fringe_benefit NUMERIC(14,2) NOT NULL,
  opening_balance NUMERIC(14,2) NOT NULL,
  closing_balance NUMERIC(14,2) NOT NULL,
  calculation_digest TEXT NOT NULL CHECK (calculation_digest ~ '^[0-9a-f]{64}$'),
  resolution TEXT NOT NULL CHECK (resolution = 'defer_instalment'),
  note TEXT NOT NULL,
  reviewed_by VARCHAR(255) NOT NULL REFERENCES users(id),
  reviewed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  deferred_from_year INTEGER NOT NULL,
  deferred_from_month INTEGER NOT NULL CHECK (deferred_from_month BETWEEN 1 AND 12),
  deferred_to_year INTEGER NOT NULL,
  deferred_to_month INTEGER NOT NULL CHECK (deferred_to_month BETWEEN 1 AND 12),
  carried_forward_at TIMESTAMPTZ,
  UNIQUE (company_id, run_id, schedule_row_id, calculation_digest)
);

CREATE INDEX IF NOT EXISTS idx_payroll_loan_reviews_run
  ON payroll_loan_instalment_reviews (company_id, run_id, employee_id);

ALTER TABLE payroll_loan_instalment_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE payroll_loan_instalment_reviews FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS payroll_loan_reviews_tenant ON payroll_loan_instalment_reviews;
CREATE POLICY payroll_loan_reviews_tenant ON payroll_loan_instalment_reviews
  FOR ALL TO app_user
  USING (
    company_id = app.current_company_id()
    AND company_id IN (SELECT auth.user_companies())
    AND COALESCE(public.company_member_actor_role(company_id) IN ('owner', 'admin', 'manager'), false)
  )
  WITH CHECK (
    company_id = app.current_company_id()
    AND company_id IN (SELECT auth.user_companies())
    AND COALESCE(public.company_member_actor_role(company_id) IN ('owner', 'admin', 'manager'), false)
  );

REVOKE ALL ON payroll_loan_instalment_reviews FROM PUBLIC, platform_admin;
GRANT SELECT, INSERT ON payroll_loan_instalment_reviews TO app_user;
GRANT UPDATE (carried_forward_at) ON payroll_loan_instalment_reviews TO app_user;

COMMENT ON TABLE payroll_loan_instalment_reviews IS
  'Audited exact-calculation approvals for blocked loan instalments and their atomic schedule carry-forward.';
