-- 1080: FibreFlow's locked weekly hours into the draft pay run (#1662 Phase 1, Hein's plan rulings 4-6). Expand only.
--
-- WHAT.
--   payroll_employees.ordinarily_works_sundays  BCEA s16: Sunday work is paid at 1.5x for an employee who ordinarily works
--     on a Sunday, 2x otherwise. FALSE on every row (the 2x default); set on the employee's work terms card.
--   payroll_external_employee_links  a FibreFlow worker (its staff id) -> an IsaFlow employee, stored the first time the
--     worker matches (FF payroll_code = employee_number, ID numbers agreeing where both are given). One link per worker
--     and one per employee, per company and source. Never rewritten: app_user may INSERT and read it, nothing else.
--   payroll_external_hours_pushes  one row per (company, source, FibreFlow lock id, lock version) applied: the payload's
--     sha256 (a retry of the same version must carry the same lines) and the result answered, which a retry gets back.
--   payroll_external_hours_workers  per push, every worker FibreFlow sent: sent or held, the reason a held one was not
--     written, the lines held, the hours and days taken off the run because the worker is held, and the totals by FibreFlow type
--     (hours). The draft run's banner lists held workers and held lines.
--   payroll_external_hours_contributions  per push, what it put on the pay run for each employee and pay period, by
--     quantity (ordinary hours, days of a day-paid worker, overtime at 1.5x, overtime at 2x). The rows of the latest version of every lock add up
--     to what FibreFlow has written on the run's cells, so a re-lock writes others + its own and expects others + its
--     previous (`carried`: a held worker whose earlier hours could not be taken back keeps them). `days`: the overtime
--     hours of each date ({"YYYY-MM-DD": hundredths}), which fill the parts of a period whose basic salary changes (1086).
--     Keyed by the run's
--     period, not the run id: a draft run that is deleted and opened again pays the same once-off rows.
--   payroll_external_hours_seen  every (company, source, lock id, version) that arrived, a version refused as a whole
--     included: an older version arriving later is refused, whatever became of the newer one.
--   payroll_external_hours_resolutions  a day held at a month end that payroll added to a run or dismissed (and undid).
--   All six tables are append-only for app_user (SELECT, INSERT on named columns). The writes on the run itself go
--   through the pay-run grid's services (payrollRunHoursInput / payrollRunUnitsInput), never this migration's tables.
--
-- RLS. 944's forced tenant policy, verbatim, on all six; app_service reaches them through 915's mirrors. No SECURITY
-- DEFINER, so no app_definer_reviews (930) row.
--
-- OLD COLOUR (the release before this one, running against this schema while the deploy switches colours):
--   payroll_employees  every reader names its columns or maps by name (mapPayrollEmployeeRow), so the new key is ignored;
--                      an insert that does not name it takes the DEFAULT. The new tables are never touched by it.
--
-- LOCKS. ADD COLUMN ... NOT NULL DEFAULT false is catalogue-only (PG 11+, a constant default). The new tables' FKs take
-- SHARE ROW EXCLUSIVE on companies and payroll_employees while they are created (writers wait, readers do not).
-- Bounded by lock_timeout (5 s to get each lock) and statement_timeout.
--
-- Rollback (down SQL; roll the code back first, to a release that never reads or writes these):
--   DROP TABLE IF EXISTS public.payroll_external_hours_contributions;
--   DROP TABLE IF EXISTS public.payroll_external_hours_workers;
--   DROP TABLE IF EXISTS public.payroll_external_hours_pushes;
--   DROP TABLE IF EXISTS public.payroll_external_hours_seen;
--   DROP TABLE IF EXISTS public.payroll_external_hours_resolutions;
--   DROP TABLE IF EXISTS public.payroll_external_employee_links;
--   ALTER TABLE public.payroll_employees DROP COLUMN IF EXISTS ordinarily_works_sundays;
--   SELECT public.app_service_sync_policies();
-- The once-off rows a push wrote on a pay run stay; they are ordinary grid rows (audited as run_input).

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.payroll_employees ADD COLUMN IF NOT EXISTS ordinarily_works_sundays BOOLEAN NOT NULL DEFAULT false;
COMMENT ON COLUMN public.payroll_employees.ordinarily_works_sundays IS
  '#1662 (1080): BCEA s16 - Sunday hours pushed from FibreFlow are paid 1.5x when true, 2x when false.';

CREATE TABLE IF NOT EXISTS public.payroll_external_employee_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source = 'fibreflow'),
  external_ref TEXT NOT NULL CHECK (external_ref ~ '^[A-Za-z0-9:._-]{1,64}$'),
  employee_id UUID NOT NULL,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT payroll_external_employee_links_employee_fk FOREIGN KEY (employee_id, company_id)
    REFERENCES public.payroll_employees (id, company_id) ON DELETE CASCADE,
  CONSTRAINT payroll_external_employee_links_ref_uq UNIQUE (company_id, source, external_ref),
  CONSTRAINT payroll_external_employee_links_employee_uq UNIQUE (company_id, source, employee_id)
);

CREATE TABLE IF NOT EXISTS public.payroll_external_hours_pushes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source = 'fibreflow'),
  external_lock_id TEXT NOT NULL CHECK (external_lock_id ~ '^[A-Za-z0-9:._-]{1,100}$'),
  version INTEGER NOT NULL CHECK (version >= 1),
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  payload_sha256 TEXT NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  result JSONB NOT NULL,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT payroll_external_hours_pushes_period CHECK (period_end >= period_start),
  CONSTRAINT payroll_external_hours_pushes_version_uq UNIQUE (company_id, source, external_lock_id, version),
  CONSTRAINT payroll_external_hours_pushes_id_company_uq UNIQUE (id, company_id)
);
CREATE INDEX IF NOT EXISTS idx_payroll_external_hours_pushes_period
  ON public.payroll_external_hours_pushes (company_id, period_start, period_end);

CREATE TABLE IF NOT EXISTS public.payroll_external_hours_workers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  push_id UUID NOT NULL,
  company_id UUID NOT NULL,
  worker_ref TEXT NOT NULL,
  worker_name TEXT NOT NULL CHECK (char_length(worker_name) BETWEEN 1 AND 200),
  payroll_code TEXT CHECK (payroll_code IS NULL OR char_length(payroll_code) BETWEEN 1 AND 20),
  employee_id UUID,
  status TEXT NOT NULL CHECK (status IN ('sent', 'held')),
  reason TEXT,
  ordinary_hours NUMERIC(8,2) NOT NULL DEFAULT 0 CHECK (ordinary_hours >= 0),
  overtime_hours NUMERIC(8,2) NOT NULL DEFAULT 0 CHECK (overtime_hours >= 0),
  sunday_hours NUMERIC(8,2) NOT NULL DEFAULT 0 CHECK (sunday_hours >= 0),
  public_holiday_hours NUMERIC(8,2) NOT NULL DEFAULT 0 CHECK (public_holiday_hours >= 0),
  leave_hours NUMERIC(8,2) NOT NULL DEFAULT 0 CHECK (leave_hours >= 0),
  sick_hours NUMERIC(8,2) NOT NULL DEFAULT 0 CHECK (sick_hours >= 0),
  unpaid_hours NUMERIC(8,2) NOT NULL DEFAULT 0 CHECK (unpaid_hours >= 0),
  held_lines JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(held_lines) = 'array'),
  public_holiday_off_hours NUMERIC(8,2) NOT NULL DEFAULT 0 CHECK (public_holiday_off_hours >= 0),
  removed_hours NUMERIC(8,2) NOT NULL DEFAULT 0 CHECK (removed_hours >= 0),
  removed_days NUMERIC(8,2) NOT NULL DEFAULT 0 CHECK (removed_days >= 0),
  company_schedule_lines INTEGER NOT NULL DEFAULT 0 CHECK (company_schedule_lines >= 0),
  full_time_assumed_lines INTEGER NOT NULL DEFAULT 0 CHECK (full_time_assumed_lines >= 0),
  CONSTRAINT payroll_external_hours_workers_push_fk FOREIGN KEY (push_id, company_id)
    REFERENCES public.payroll_external_hours_pushes (id, company_id) ON DELETE CASCADE,
  CONSTRAINT payroll_external_hours_workers_reason CHECK ((status = 'held') = (reason IS NOT NULL)),
  CONSTRAINT payroll_external_hours_workers_uq UNIQUE (push_id, worker_ref)
);

CREATE TABLE IF NOT EXISTS public.payroll_external_hours_contributions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  push_id UUID NOT NULL,
  company_id UUID NOT NULL,
  employee_id UUID NOT NULL,
  pay_frequency TEXT NOT NULL CHECK (pay_frequency IN ('monthly', 'fortnightly', 'weekly')),
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  run_id UUID,
  kind TEXT NOT NULL CHECK (kind IN ('ordinary', 'day', 'overtime_1_5', 'overtime_2')),
  quantity NUMERIC(8,2) NOT NULL CHECK (quantity > 0),
  carried BOOLEAN NOT NULL,
  days JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(days) = 'object'),
  CONSTRAINT payroll_external_hours_contributions_push_fk FOREIGN KEY (push_id, company_id)
    REFERENCES public.payroll_external_hours_pushes (id, company_id) ON DELETE CASCADE,
  CONSTRAINT payroll_external_hours_contributions_period CHECK (period_end >= period_start),
  CONSTRAINT payroll_external_hours_contributions_uq UNIQUE (push_id, employee_id, pay_frequency, period_start, kind)
);
CREATE INDEX IF NOT EXISTS idx_payroll_external_hours_contributions_cell
  ON public.payroll_external_hours_contributions (company_id, employee_id, pay_frequency, period_start);

CREATE TABLE IF NOT EXISTS public.payroll_external_hours_seen (
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source = 'fibreflow'),
  external_lock_id TEXT NOT NULL CHECK (external_lock_id ~ '^[A-Za-z0-9:._-]{1,100}$'),
  version INTEGER NOT NULL CHECK (version >= 1),
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT payroll_external_hours_seen_pk PRIMARY KEY (company_id, source, external_lock_id, version)
);

-- A held month-end day: payroll's events, append-only. 'added' carries what was written on the run (it counts as FibreFlow's
-- on that cell); the unique index lets each held day be added once, ever. A dismissal is undone by a later 'restored' row.
CREATE TABLE IF NOT EXISTS public.payroll_external_hours_resolutions (
  seq BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source = 'fibreflow'),
  external_lock_id TEXT NOT NULL CHECK (external_lock_id ~ '^[A-Za-z0-9:._-]{1,100}$'),
  employee_id UUID NOT NULL,
  work_date DATE NOT NULL,
  hour_type TEXT NOT NULL CHECK (hour_type ~ '^[a-z_]{1,30}$'),
  hours NUMERIC(8,2) NOT NULL CHECK (hours > 0),
  action TEXT NOT NULL CHECK (action IN ('added', 'dismissed', 'restored')),
  reason TEXT CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 300),
  run_id UUID NOT NULL,
  pay_frequency TEXT CHECK (pay_frequency = 'monthly'),
  period_start DATE,
  period_end DATE,
  kind TEXT CHECK (kind IN ('ordinary', 'day', 'overtime_1_5', 'overtime_2')),
  quantity NUMERIC(8,2) CHECK (quantity > 0),
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT payroll_external_hours_resolutions_employee_fk FOREIGN KEY (employee_id, company_id)
    REFERENCES public.payroll_employees (id, company_id) ON DELETE CASCADE,
  CONSTRAINT payroll_external_hours_resolutions_added CHECK (
    num_nonnulls(pay_frequency, period_start, period_end, kind, quantity) = CASE WHEN action = 'added' THEN 5 ELSE 0 END),
  CONSTRAINT payroll_external_hours_resolutions_reason CHECK ((action = 'dismissed') = (reason IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_payroll_external_hours_added_once ON public.payroll_external_hours_resolutions
  (company_id, source, external_lock_id, employee_id, work_date, hour_type) WHERE action = 'added';

-- ── Tenancy: 944's policy, verbatim ─────────────────────────────────────────

ALTER TABLE public.payroll_external_employee_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_external_employee_links FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.payroll_external_employee_links;
CREATE POLICY tenant_isolation ON public.payroll_external_employee_links FOR ALL TO app_user
  USING (company_id = app.current_company_id() AND company_id IN (SELECT auth.user_companies()))
  WITH CHECK (company_id = app.current_company_id() AND company_id IN (SELECT auth.user_companies()));

ALTER TABLE public.payroll_external_hours_pushes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_external_hours_pushes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.payroll_external_hours_pushes;
CREATE POLICY tenant_isolation ON public.payroll_external_hours_pushes FOR ALL TO app_user
  USING (company_id = app.current_company_id() AND company_id IN (SELECT auth.user_companies()))
  WITH CHECK (company_id = app.current_company_id() AND company_id IN (SELECT auth.user_companies()));

ALTER TABLE public.payroll_external_hours_workers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_external_hours_workers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.payroll_external_hours_workers;
CREATE POLICY tenant_isolation ON public.payroll_external_hours_workers FOR ALL TO app_user
  USING (company_id = app.current_company_id() AND company_id IN (SELECT auth.user_companies()))
  WITH CHECK (company_id = app.current_company_id() AND company_id IN (SELECT auth.user_companies()));

ALTER TABLE public.payroll_external_hours_contributions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_external_hours_contributions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.payroll_external_hours_contributions;
CREATE POLICY tenant_isolation ON public.payroll_external_hours_contributions FOR ALL TO app_user
  USING (company_id = app.current_company_id() AND company_id IN (SELECT auth.user_companies()))
  WITH CHECK (company_id = app.current_company_id() AND company_id IN (SELECT auth.user_companies()));

ALTER TABLE public.payroll_external_hours_seen ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_external_hours_seen FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.payroll_external_hours_seen;
CREATE POLICY tenant_isolation ON public.payroll_external_hours_seen FOR ALL TO app_user
  USING (company_id = app.current_company_id() AND company_id IN (SELECT auth.user_companies()))
  WITH CHECK (company_id = app.current_company_id() AND company_id IN (SELECT auth.user_companies()));

ALTER TABLE public.payroll_external_hours_resolutions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_external_hours_resolutions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.payroll_external_hours_resolutions;
CREATE POLICY tenant_isolation ON public.payroll_external_hours_resolutions FOR ALL TO app_user
  USING (company_id = app.current_company_id() AND company_id IN (SELECT auth.user_companies()))
  WITH CHECK (company_id = app.current_company_id() AND company_id IN (SELECT auth.user_companies()));

-- 348's default privileges gave app_user every command: take them back, grant per column. Append-only.
REVOKE ALL ON public.payroll_external_employee_links FROM app_user;
REVOKE ALL ON public.payroll_external_hours_pushes FROM app_user;
REVOKE ALL ON public.payroll_external_hours_workers FROM app_user;
REVOKE ALL ON public.payroll_external_hours_contributions FROM app_user;
REVOKE ALL ON public.payroll_external_hours_seen FROM app_user;
REVOKE ALL ON public.payroll_external_hours_resolutions FROM app_user;
GRANT SELECT ON public.payroll_external_employee_links, public.payroll_external_hours_pushes,
  public.payroll_external_hours_workers, public.payroll_external_hours_contributions,
  public.payroll_external_hours_seen TO app_user;
GRANT INSERT (company_id, source, external_lock_id, version, created_by) ON public.payroll_external_hours_seen TO app_user;
GRANT INSERT (company_id, source, external_ref, employee_id, created_by) ON public.payroll_external_employee_links TO app_user;
GRANT INSERT (id, company_id, source, external_lock_id, version, period_start, period_end, payload_sha256, result, created_by)
  ON public.payroll_external_hours_pushes TO app_user;
GRANT INSERT (push_id, company_id, worker_ref, worker_name, payroll_code, employee_id, status, reason, ordinary_hours,
  overtime_hours, sunday_hours, public_holiday_hours, leave_hours, sick_hours, unpaid_hours, held_lines,
  public_holiday_off_hours, removed_hours, removed_days, company_schedule_lines,
  full_time_assumed_lines) ON public.payroll_external_hours_workers TO app_user;
GRANT INSERT (push_id, company_id, employee_id, pay_frequency, period_start, period_end, run_id, kind, quantity, carried, days)
  ON public.payroll_external_hours_contributions TO app_user;

GRANT SELECT ON public.payroll_external_hours_resolutions TO app_user;
GRANT INSERT (company_id, source, external_lock_id, employee_id, work_date, hour_type, hours, action, reason, run_id,
  pay_frequency, period_start, period_end, kind, quantity, created_by) ON public.payroll_external_hours_resolutions TO app_user;

DO $$
BEGIN
  IF pg_catalog.has_table_privilege('app_user', 'public.payroll_external_hours_contributions', 'UPDATE')
     OR pg_catalog.has_table_privilege('app_user', 'public.payroll_external_hours_contributions', 'DELETE')
     OR pg_catalog.has_table_privilege('app_user', 'public.payroll_external_hours_pushes', 'UPDATE')
     OR pg_catalog.has_table_privilege('app_user', 'public.payroll_external_hours_seen', 'UPDATE')
     OR pg_catalog.has_table_privilege('app_user', 'public.payroll_external_hours_seen', 'DELETE')
     OR pg_catalog.has_table_privilege('app_user', 'public.payroll_external_employee_links', 'UPDATE')
     OR pg_catalog.has_table_privilege('app_user', 'public.payroll_external_hours_resolutions', 'UPDATE')
     OR pg_catalog.has_table_privilege('app_user', 'public.payroll_external_hours_resolutions', 'DELETE') THEN
    RAISE EXCEPTION '1080: app_user can rewrite an append-only FibreFlow hours table';
  END IF;
END $$;

-- The service pool reaches the tables through the mirrors 915 creates from the app_user policies.
SELECT public.app_service_sync_policies();
