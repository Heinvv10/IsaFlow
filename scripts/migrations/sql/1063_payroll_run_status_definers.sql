-- 1063: wave 7 AD1 (W6 part 1). Every application write of payroll_run_headers.status and approval_history goes
-- through one reviewed SECURITY DEFINER function per transition, which re-checks in SQL who is writing, for which
-- company, and the state rule of that transition, as 872 does for approval_requests.
--
-- WHAT
--   One definer per transition (owner migration_admin, BYPASSRLS; search_path pinned, pg_temp last; EXECUTE for
--   app_user only; each registered in app_definer_reviews, 930):
--     payroll_run_set_calculated      draft | calculated            -> calculated   (calculatePayrollRun's totals)
--     payroll_run_approve             draft | calculated, or approved with no journal -> approved
--     payroll_run_reopen              approved                      -> calculated   (adds the approval it ends to
--                                                                                    approval_history)
--     payroll_run_mark_paid           approved, with its approval stamp -> paid
--     payroll_run_cancel_off_cycle    off-cycle draft | calculated, never approved, no lines -> cancelled
--     payroll_run_reset_off_cycle_draft  off-cycle bonus draft | calculated, no lines, no pending request -> draft
--     payroll_run_delete_draft        a draft never calculated, approved or put up for approval -> deleted
--     payroll_run_cancel_regular      a calculated regular run with no approval evidence and no lines -> deleted
--   Each writes exactly what the service's own statement wrote before (census, by statement, in the PR body).
--   approved_taxed_employees is not written by payroll_run_reopen: reopenPayrollRun sets it in a separate statement
--   just before (it is built from lineRemunerationBeforeDeductionsSql, which has one TypeScript source), and AD2
--   leaves that column with app_user.
--
--   Checks in SQL, before any write, in every definer (helpers below; none is executable by an app role):
--     the caller: the JWT subject (auth.uid()) is set, the company is the session company (app.current_company_id()),
--       and the subject is an owner, admin or manager of it (withWriteAccess's DEFAULT_WRITE_ROLES: every route and
--       MCP tool that reaches these writes is behind it; census in the PR). PR001 forged caller/company/actor,
--       PR002 role. A caller that bypasses RLS (a script, a migration, a fixture as the table owner: 872's exemption)
--       skips the caller checks only;
--     an actor column the caller names (prepared_by, approved_by, paid_by, cancelled_by) is the caller, except:
--       prepared_by may be the run's creator (calculatePayrollRun falls back to created_by), and approved_by may be
--       the person who decided the run's approved R-035 request for exactly this plan hash (readPayRunDecision);
--     the state rule of the transition, read under a row lock: PR003 (the run is not this company's, or not in a
--       state the transition starts from). The services judge everything first; a PR003 there is a fault.
--   Not re-checked here (stays in TypeScript, as before): the payroll engine's figures, the approval gate and R-035
--   clearance, the plan hash, EMP201 filing, mark-paid's evidence (1053's trigger already binds it), Login-as.
--
-- THE TRIGGERS STILL BIND. Inside a definer current_user is migration_admin, which payroll_run_trusted_restore
--   (999x) treats as a trusted restore identity: the history guard, the paid-evidence rules (1053) and the approval
--   evidence stamp (1054) would all stand aside for the definers' own statements. Each definer therefore sets
--   app.payroll_run_status_definer = 'on' on entry (payroll_run_status_definer_enter) and puts the previous value
--   back before it returns, and payroll_run_trusted_restore answers false while it is 'on'. Setting it can only take
--   trust away, so a caller gains nothing by setting it too.
--
-- BOUNDARY (872's): the caller checks read request.jwt.claims and app.current_company_id, ordinary GUCs; raw SQL as
--   app_user can set them, or RESET ROLE from the login. This binds application code paths that did not choose their
--   own claims or role, not an attacker already running SQL (N3).
--
-- OLD COLOUR: expand only. No privilege is revoked (AD2 revokes app_user's UPDATE of status / approval_history in a
--   later release). The previous release keeps writing the table directly, as it does today; it never calls these
--   functions. payroll_run_trusted_restore answers exactly as before unless the new GUC is 'on', which only the new
--   functions set. A code-only rollback leaves the functions unused.
--
-- ROLLBACK (by hand, code first):
--   DROP FUNCTION IF EXISTS public.payroll_run_set_calculated(uuid, uuid, numeric, numeric, numeric, numeric, numeric, numeric, integer, text, integer),
--     public.payroll_run_approve(uuid, uuid, text, text), public.payroll_run_reopen(uuid, uuid),
--     public.payroll_run_mark_paid(uuid, uuid, text, text, date), public.payroll_run_cancel_off_cycle(uuid, uuid, text),
--     public.payroll_run_reset_off_cycle_draft(uuid, uuid), public.payroll_run_delete_draft(uuid, uuid),
--     public.payroll_run_cancel_regular(uuid, uuid), public.payroll_run_status_assert_caller(uuid, text),
--     public.payroll_run_status_caller_bypasses(), public.payroll_run_status_definer_enter();
--   DELETE FROM public.app_definer_reviews WHERE signature LIKE 'payroll\_run\_%' AND signature IN (
--     'payroll_run_set_calculated(uuid,uuid,numeric,numeric,numeric,numeric,numeric,numeric,integer,text,integer)',
--     'payroll_run_approve(uuid,uuid,text,text)', 'payroll_run_reopen(uuid,uuid)',
--     'payroll_run_mark_paid(uuid,uuid,text,text,date)', 'payroll_run_cancel_off_cycle(uuid,uuid,text)',
--     'payroll_run_reset_off_cycle_draft(uuid,uuid)', 'payroll_run_delete_draft(uuid,uuid)',
--     'payroll_run_cancel_regular(uuid,uuid)');
--   Then re-run 999x's CREATE OR REPLACE of payroll_run_trusted_restore (the body without the GUC clause).

SET LOCAL lock_timeout = '5s';

-- What the definers read and write as their owner (dev and the fixture already grant it; production is not assumed).
-- company_users (930 writes it on the migration_admin pool) and the journals 1053's trigger reads are migration_admin's
-- already; the halts below refuse a database where any of these is missing.
GRANT SELECT, UPDATE, DELETE ON public.payroll_run_headers TO migration_admin;
GRANT SELECT ON public.approval_requests, public.payroll_run_lines,
  public.payroll_run_directive_uses, public.tax_directive_payments, public.payroll_loan_payments,
  public.payroll_garnishee_deductions, public.payroll_bank_files, public.payslip_deliveries TO migration_admin;

-- ── 0. The triggers keep binding inside the definers ──────────────────────────
CREATE OR REPLACE FUNCTION public.payroll_run_trusted_restore(rel regclass) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT pg_catalog.current_setting('app.payroll_run_status_definer', true) IS DISTINCT FROM 'on'
     AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r
     WHERE r.rolname = current_user
       AND (r.rolsuper OR r.rolname = 'migration_admin'
            OR r.oid = (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = rel))
  )
$$;

-- ── 1. Helpers (owner only; the definers call them as owner) ──────────────────

-- 872's approval_request_caller_bypasses, for this file's definers: the role that CALLED the definer (the caller's
-- SET ROLE survives in the `role` setting; 'none' = the session user) bypasses RLS or is a superuser.
CREATE OR REPLACE FUNCTION public.payroll_run_status_caller_bypasses() RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r
     WHERE r.rolname = CASE pg_catalog.current_setting('role')
                         WHEN 'none' THEN session_user::pg_catalog.text
                         ELSE pg_catalog.current_setting('role') END
       AND (r.rolbypassrls OR r.rolsuper))
$$;

-- The caller is the session's own signed-in user, writing for the session company, as a write role of it; p_actor
-- (when given) is that user. A caller that bypasses RLS is exempt (872's exemption).
CREATE OR REPLACE FUNCTION public.payroll_run_status_assert_caller(p_company uuid, p_actor text) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_uid text := NULLIF(auth.uid(), '');
  v_role text;
BEGIN
  IF public.payroll_run_status_caller_bypasses() THEN
    RETURN;
  END IF;
  IF v_uid IS NULL OR p_company IS NULL OR app.current_company_id() IS DISTINCT FROM p_company THEN
    RAISE EXCEPTION 'payroll run status: only the signed-in user may change a pay run, for the session''s own company'
      USING ERRCODE = 'PR001';
  END IF;
  IF p_actor IS NOT NULL AND pg_catalog.lower(p_actor) <> pg_catalog.lower(v_uid) THEN
    RAISE EXCEPTION 'payroll run status: a pay run is changed in the name of the signed-in user only' USING ERRCODE = 'PR001';
  END IF;
  -- The role as the app reads it (normalizeCompanyRole, LEGACY_ROLE_MAP in src/lib/auth/companyRoles.ts): a stored legacy
  -- accountant / bookkeeper is a manager there, so withWriteAccess admits it and this must too (1010c's trigger rewrites
  -- any new one; this is for a row written around it). The legacy read-only names map to viewer, refused either way.
  SELECT CASE WHEN cu.role::text IN ('accountant', 'bookkeeper') THEN 'manager' ELSE cu.role::text END INTO v_role
    FROM public.company_users cu WHERE cu.company_id = p_company AND cu.user_id = v_uid;
  IF NOT COALESCE(v_role = ANY (ARRAY['owner', 'admin', 'manager']), false) THEN
    RAISE EXCEPTION 'Your role (%) does not allow this action.', COALESCE(v_role, 'none') USING ERRCODE = 'PR002';
  END IF;
END
$$;

-- Marks the transaction as inside one of this file's definers (payroll_run_trusted_restore then answers false) and
-- returns the previous value, which the definer puts back before it returns. A function SET clause would be simpler,
-- but a non-superuser cannot attach a custom placeholder to a function (PG 15+), and production migrates as one.
-- On an error the transaction (or the caller's savepoint) rolls the set_config back with everything else.
CREATE OR REPLACE FUNCTION public.payroll_run_status_definer_enter() RETURNS text
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_was text := pg_catalog.current_setting('app.payroll_run_status_definer', true);
BEGIN
  PERFORM pg_catalog.set_config('app.payroll_run_status_definer', 'on', true);
  RETURN v_was;
END
$$;

-- ── 2. The transitions ────────────────────────────────────────────────────────

-- calculatePayrollRun (saveCalculatedRunTotals): draft | calculated -> calculated, with the run's totals.
CREATE OR REPLACE FUNCTION public.payroll_run_set_calculated(
  p_company uuid, p_run uuid, p_gross numeric, p_paye numeric, p_uif numeric, p_sdl numeric, p_eti numeric,
  p_net numeric, p_employee_count integer, p_prepared_by text, p_calculation_version integer
) RETURNS SETOF public.payroll_run_headers
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v public.payroll_run_headers%ROWTYPE;
  v_was text := public.payroll_run_status_definer_enter();
BEGIN
  PERFORM public.payroll_run_status_assert_caller(p_company, NULL);
  SELECT h.* INTO v FROM public.payroll_run_headers h WHERE h.id = p_run AND h.company_id = p_company FOR UPDATE;
  IF NOT FOUND OR v.status NOT IN ('draft', 'calculated') THEN
    RAISE EXCEPTION 'payroll_run_set_calculated: only a draft or calculated run of this company is calculated (it is %)',
      COALESCE(v.status, 'not found') USING ERRCODE = 'PR003';
  END IF;
  IF NOT public.payroll_run_status_caller_bypasses() AND p_prepared_by IS NOT NULL
     AND pg_catalog.lower(p_prepared_by) <> pg_catalog.lower(auth.uid())
     AND pg_catalog.lower(p_prepared_by) IS DISTINCT FROM pg_catalog.lower(v.created_by) THEN
    RAISE EXCEPTION 'payroll_run_set_calculated: the preparer is the signed-in user or the run''s creator' USING ERRCODE = 'PR001';
  END IF;
  UPDATE public.payroll_run_headers SET
    status = 'calculated', total_gross = p_gross, total_taxable = p_gross, total_paye = p_paye, total_uif = p_uif,
    total_sdl = p_sdl, total_eti = p_eti, total_net = p_net, employee_count = p_employee_count,
    prepared_by = p_prepared_by, approval_plan_hash = NULL, approval_revision = gen_random_uuid(), updated_at = now(),
    -- the clock, not the transaction's start (payrollRunRecalcGate)
    calculated_at = clock_timestamp(), calculation_version = p_calculation_version
  WHERE id = p_run AND company_id = p_company
  RETURNING * INTO v;
  PERFORM set_config('app.payroll_run_status_definer', COALESCE(v_was, ''), true);
  RETURN NEXT v;
END
$$;

-- approvePayrollRun: draft | calculated, or approved with no journal (re-approval to post) -> approved.
CREATE OR REPLACE FUNCTION public.payroll_run_approve(p_company uuid, p_run uuid, p_approved_by text, p_plan_hash text)
RETURNS SETOF public.payroll_run_headers
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v public.payroll_run_headers%ROWTYPE;
  v_was text := public.payroll_run_status_definer_enter();
BEGIN
  PERFORM public.payroll_run_status_assert_caller(p_company, NULL);
  SELECT h.* INTO v FROM public.payroll_run_headers h WHERE h.id = p_run AND h.company_id = p_company FOR UPDATE;
  IF NOT FOUND OR p_plan_hash IS NULL OR p_approved_by IS NULL
     OR NOT (v.status IN ('draft', 'calculated') OR (v.status = 'approved' AND v.journal_entry_id IS NULL)) THEN
    RAISE EXCEPTION 'payroll_run_approve: only a draft or calculated run (or an approved one with no journal) of this company is approved, with a plan (it is %)',
      COALESCE(v.status, 'not found') USING ERRCODE = 'PR003';
  END IF;
  -- The header names who DECIDED: the caller, or the decider of the run's approved request for this exact plan.
  IF NOT public.payroll_run_status_caller_bypasses()
     AND pg_catalog.lower(p_approved_by) <> pg_catalog.lower(auth.uid())
     AND NOT EXISTS (SELECT 1 FROM public.approval_requests r
                      WHERE r.company_id = p_company AND r.document_type = 'pay_run' AND r.document_id = p_run
                        AND r.status = 'approved' AND r.document_digest = p_plan_hash
                        AND pg_catalog.lower(r.decided_by::text) = pg_catalog.lower(p_approved_by)) THEN
    RAISE EXCEPTION 'payroll_run_approve: the approver is the signed-in user or the decider of this plan''s approved request'
      USING ERRCODE = 'PR001';
  END IF;
  UPDATE public.payroll_run_headers SET
    status = 'approved', approved_by = p_approved_by,
    approved_at = CASE WHEN status = 'approved' AND approved_at IS NOT NULL THEN approved_at ELSE clock_timestamp() END,
    lines_confirmed_at = clock_timestamp(), approved_plan_hash = p_plan_hash, approval_plan_hash = p_plan_hash,
    updated_at = now()
  WHERE id = p_run AND company_id = p_company
  RETURNING * INTO v;
  PERFORM set_config('app.payroll_run_status_definer', COALESCE(v_was, ''), true);
  RETURN NEXT v;
END
$$;

-- reopenPayrollRun: approved -> calculated; the approval it ends joins approval_history as [approved_at, now).
CREATE OR REPLACE FUNCTION public.payroll_run_reopen(p_company uuid, p_run uuid)
RETURNS SETOF public.payroll_run_headers
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v public.payroll_run_headers%ROWTYPE;
  v_was text := public.payroll_run_status_definer_enter();
BEGIN
  PERFORM public.payroll_run_status_assert_caller(p_company, NULL);
  SELECT h.* INTO v FROM public.payroll_run_headers h WHERE h.id = p_run AND h.company_id = p_company FOR UPDATE;
  IF NOT FOUND OR v.status <> 'approved' THEN
    RAISE EXCEPTION 'payroll_run_reopen: only an approved run of this company is reopened (it is %)',
      COALESCE(v.status, 'not found') USING ERRCODE = 'PR003';
  END IF;
  UPDATE public.payroll_run_headers h SET
    status = 'calculated', approved_by = NULL, approved_at = NULL, approval_grandfathered_at = NULL,
    approval_plan_hash = NULL, approval_revision = gen_random_uuid(), reopened_at = c.now,
    -- A run with neither stamp was never final: no approval is kept. A grandfathered run keeps the range unbounded
    -- below; a clock stepped back past approved_at gives an empty range, not an inverted one (reopenPayrollRun).
    approval_history = COALESCE(h.approval_history, '{}'::tstzmultirange)
      + CASE WHEN h.approved_at IS NULL AND h.approval_grandfathered_at IS NULL THEN '{}'::tstzmultirange
             ELSE tstzmultirange(tstzrange(CASE WHEN h.approved_at > c.now THEN c.now ELSE h.approved_at END, c.now, '[)')) END,
    updated_at = now()
  FROM (SELECT clock_timestamp() AS now) c
  WHERE h.id = p_run AND h.company_id = p_company
  RETURNING h.* INTO v;
  PERFORM set_config('app.payroll_run_status_definer', COALESCE(v_was, ''), true);
  RETURN NEXT v;
END
$$;

-- markPayrollRunPaid: approved (with its approval on record) -> paid. 1053's trigger stamps paid_at / paid_by and
-- refuses a run without its journal in force or without payment evidence.
CREATE OR REPLACE FUNCTION public.payroll_run_mark_paid(p_company uuid, p_run uuid, p_paid_by text, p_reference text, p_paid_on date)
RETURNS SETOF public.payroll_run_headers
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v public.payroll_run_headers%ROWTYPE;
  v_was text := public.payroll_run_status_definer_enter();
BEGIN
  PERFORM public.payroll_run_status_assert_caller(p_company, p_paid_by);
  SELECT h.* INTO v FROM public.payroll_run_headers h WHERE h.id = p_run AND h.company_id = p_company FOR UPDATE;
  IF NOT FOUND OR v.status <> 'approved' OR COALESCE(v.approved_at, v.approval_grandfathered_at) IS NULL THEN
    RAISE EXCEPTION 'payroll_run_mark_paid: only an approved run of this company, with its approval on record, is marked paid (it is %)',
      COALESCE(v.status, 'not found') USING ERRCODE = 'PR003';
  END IF;
  UPDATE public.payroll_run_headers SET
    status = 'paid', paid_by = p_paid_by, paid_reference = p_reference, paid_on = p_paid_on, updated_at = now()
  WHERE id = p_run AND company_id = p_company
  RETURNING * INTO v;
  PERFORM set_config('app.payroll_run_status_definer', COALESCE(v_was, ''), true);
  RETURN NEXT v;
END
$$;

-- cancelOffCycleRun: an off-cycle draft | calculated run never approved (no journal, directive use or claim, loan
-- payment), its lines already deleted -> cancelled, totals zeroed.
CREATE OR REPLACE FUNCTION public.payroll_run_cancel_off_cycle(p_company uuid, p_run uuid, p_cancelled_by text)
RETURNS SETOF public.payroll_run_headers
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v public.payroll_run_headers%ROWTYPE;
  v_was text := public.payroll_run_status_definer_enter();
BEGIN
  PERFORM public.payroll_run_status_assert_caller(p_company, p_cancelled_by);
  SELECT h.* INTO v FROM public.payroll_run_headers h WHERE h.id = p_run AND h.company_id = p_company FOR UPDATE;
  IF NOT FOUND OR v.run_kind <> 'off_cycle' OR v.status NOT IN ('draft', 'calculated') OR v.journal_entry_id IS NOT NULL
     OR EXISTS (SELECT 1 FROM public.payroll_run_directive_uses d WHERE d.run_id = p_run AND d.company_id = p_company)
     OR EXISTS (SELECT 1 FROM public.tax_directive_payments t WHERE t.payroll_run_id = p_run AND t.company_id = p_company)
     OR EXISTS (SELECT 1 FROM public.payroll_loan_payments p WHERE p.run_id = p_run)
     OR EXISTS (SELECT 1 FROM public.payroll_run_lines l WHERE l.run_id = p_run) THEN
    RAISE EXCEPTION 'payroll_run_cancel_off_cycle: only a never-approved off-cycle draft or calculated run of this company, with its lines removed, is cancelled (it is % %)',
      COALESCE(v.run_kind, ''), COALESCE(v.status, 'not found') USING ERRCODE = 'PR003';
  END IF;
  UPDATE public.payroll_run_headers SET
    status = 'cancelled', total_gross = 0, total_taxable = 0, total_paye = 0, total_uif = 0, total_sdl = 0,
    total_eti = 0, total_net = 0, employee_count = 0, approval_plan_hash = NULL,
    cancelled_by = p_cancelled_by, cancelled_at = now()
  WHERE id = p_run AND company_id = p_company
  RETURNING * INTO v;
  PERFORM set_config('app.payroll_run_status_definer', COALESCE(v_was, ''), true);
  RETURN NEXT v;
END
$$;

-- setOffCycleBonusAmount: an off-cycle bonus draft | calculated run with no pending approval request, its lines
-- already deleted -> draft, totals zeroed (nothing costed on the old amount can be approved).
CREATE OR REPLACE FUNCTION public.payroll_run_reset_off_cycle_draft(p_company uuid, p_run uuid)
RETURNS SETOF public.payroll_run_headers
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v public.payroll_run_headers%ROWTYPE;
  v_was text := public.payroll_run_status_definer_enter();
BEGIN
  PERFORM public.payroll_run_status_assert_caller(p_company, NULL);
  SELECT h.* INTO v FROM public.payroll_run_headers h WHERE h.id = p_run AND h.company_id = p_company FOR UPDATE;
  IF NOT FOUND OR v.run_kind <> 'off_cycle' OR v.off_cycle_reason IS DISTINCT FROM 'bonus'
     OR v.status NOT IN ('draft', 'calculated')
     OR EXISTS (SELECT 1 FROM public.approval_requests r WHERE r.company_id = p_company AND r.document_type = 'pay_run'
                  AND r.document_id = p_run AND r.status = 'pending')
     OR EXISTS (SELECT 1 FROM public.payroll_run_lines l WHERE l.run_id = p_run) THEN
    RAISE EXCEPTION 'payroll_run_reset_off_cycle_draft: only an off-cycle bonus draft or calculated run of this company, with no pending request and its lines removed, goes back to draft (it is % %)',
      COALESCE(v.run_kind, ''), COALESCE(v.status, 'not found') USING ERRCODE = 'PR003';
  END IF;
  UPDATE public.payroll_run_headers SET
    status = 'draft', total_gross = 0, total_taxable = 0, total_paye = 0, total_uif = 0, total_sdl = 0,
    total_eti = 0, total_net = 0, employee_count = 0, approval_plan_hash = NULL
  WHERE id = p_run AND company_id = p_company
  RETURNING * INTO v;
  PERFORM set_config('app.payroll_run_status_definer', COALESCE(v_was, ''), true);
  RETURN NEXT v;
END
$$;

-- deleteDraftPayrollRun: a draft never calculated, approved or put up for approval -> deleted. Returns the run id.
CREATE OR REPLACE FUNCTION public.payroll_run_delete_draft(p_company uuid, p_run uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v public.payroll_run_headers%ROWTYPE;
  v_was text := public.payroll_run_status_definer_enter();
BEGIN
  PERFORM public.payroll_run_status_assert_caller(p_company, NULL);
  SELECT h.* INTO v FROM public.payroll_run_headers h WHERE h.id = p_run AND h.company_id = p_company FOR UPDATE;
  IF NOT FOUND OR v.status <> 'draft' OR v.calculated_at IS NOT NULL
     OR num_nonnulls(v.approved_at, v.approval_grandfathered_at, v.approval_evidence_at, v.reopened_at) > 0
     OR NOT COALESCE(isempty(v.approval_history), true)
     OR EXISTS (SELECT 1 FROM public.payroll_run_lines l WHERE l.run_id = p_run)
     OR EXISTS (SELECT 1 FROM public.approval_requests r WHERE r.company_id = p_company AND r.document_id = p_run) THEN
    RAISE EXCEPTION 'payroll_run_delete_draft: only a draft of this company never calculated, approved or put up for approval is deleted (it is %)',
      COALESCE(v.status, 'not found') USING ERRCODE = 'PR003';
  END IF;
  DELETE FROM public.payroll_run_headers WHERE id = p_run AND company_id = p_company;
  PERFORM set_config('app.payroll_run_status_definer', COALESCE(v_was, ''), true);
  RETURN p_run;
END
$$;

-- cancelRegularRun (wave 7 CX): a calculated regular run with no approval evidence, its lines, garnishee deductions
-- and pending request already gone -> deleted. Returns the run id.
CREATE OR REPLACE FUNCTION public.payroll_run_cancel_regular(p_company uuid, p_run uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v public.payroll_run_headers%ROWTYPE;
  v_was text := public.payroll_run_status_definer_enter();
BEGIN
  PERFORM public.payroll_run_status_assert_caller(p_company, NULL);
  SELECT h.* INTO v FROM public.payroll_run_headers h WHERE h.id = p_run AND h.company_id = p_company FOR UPDATE;
  IF NOT FOUND OR v.run_kind <> 'regular' OR v.status <> 'calculated' OR v.journal_entry_id IS NOT NULL
     OR num_nonnulls(v.approved_at, v.approval_grandfathered_at, v.approval_evidence_at, v.reopened_at,
                     v.lines_confirmed_at, v.paid_at) > 0
     OR NOT COALESCE(isempty(v.approval_history), true)
     OR EXISTS (SELECT 1 FROM public.payroll_run_lines l WHERE l.run_id = p_run)
     OR EXISTS (SELECT 1 FROM public.approval_requests r WHERE r.company_id = p_company AND r.document_type = 'pay_run'
                  AND r.document_id = p_run AND r.status IN ('pending', 'approved'))
     OR EXISTS (SELECT 1 FROM public.payroll_run_directive_uses d WHERE d.run_id = p_run AND d.company_id = p_company)
     OR EXISTS (SELECT 1 FROM public.tax_directive_payments t WHERE t.payroll_run_id = p_run AND t.company_id = p_company)
     OR EXISTS (SELECT 1 FROM public.payroll_garnishee_deductions g WHERE g.run_id = p_run AND g.company_id = p_company)
     OR EXISTS (SELECT 1 FROM public.payroll_bank_files f WHERE f.run_id = p_run AND f.company_id = p_company)
     OR EXISTS (SELECT 1 FROM public.payslip_deliveries p WHERE p.run_id = p_run AND p.company_id = p_company) THEN
    RAISE EXCEPTION 'payroll_run_cancel_regular: only a calculated regular run of this company that was never approved, with its lines, deductions and pending request removed, is cancelled (it is % %)',
      COALESCE(v.run_kind, ''), COALESCE(v.status, 'not found') USING ERRCODE = 'PR003';
  END IF;
  DELETE FROM public.payroll_run_headers WHERE id = p_run AND company_id = p_company;
  PERFORM set_config('app.payroll_run_status_definer', COALESCE(v_was, ''), true);
  RETURN p_run;
END
$$;

-- ── 3. Owner and privileges ───────────────────────────────────────────────────
DO $$
DECLARE
  v_fn text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
      'public.payroll_run_status_caller_bypasses()', 'public.payroll_run_status_assert_caller(uuid, text)',
      'public.payroll_run_status_definer_enter()'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO migration_admin', v_fn);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn);
  END LOOP;
  FOREACH v_fn IN ARRAY ARRAY[
      'public.payroll_run_set_calculated(uuid, uuid, numeric, numeric, numeric, numeric, numeric, numeric, integer, text, integer)',
      'public.payroll_run_approve(uuid, uuid, text, text)', 'public.payroll_run_reopen(uuid, uuid)',
      'public.payroll_run_mark_paid(uuid, uuid, text, text, date)', 'public.payroll_run_cancel_off_cycle(uuid, uuid, text)',
      'public.payroll_run_reset_off_cycle_draft(uuid, uuid)', 'public.payroll_run_delete_draft(uuid, uuid)',
      'public.payroll_run_cancel_regular(uuid, uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO migration_admin', v_fn);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO app_user', v_fn);
  END LOOP;
END $$;

-- A schema default may hand new functions to other roles: strip EXECUTE from every grantee but the owner and, on the
-- eight definers, app_user. This file's functions only, by name (payroll_run_final_state keeps its grants).
DO $$
DECLARE
  v_fn regprocedure;
  v_grantee text;
BEGIN
  FOR v_fn IN SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'public' AND p.proname IN (
                 'payroll_run_set_calculated', 'payroll_run_approve', 'payroll_run_reopen', 'payroll_run_mark_paid',
                 'payroll_run_cancel_off_cycle', 'payroll_run_reset_off_cycle_draft', 'payroll_run_delete_draft',
                 'payroll_run_cancel_regular', 'payroll_run_status_caller_bypasses', 'payroll_run_status_assert_caller',
                 'payroll_run_status_definer_enter') LOOP
    FOR v_grantee IN
      SELECT DISTINCT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END
        FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
        LEFT JOIN pg_roles r ON r.oid = a.grantee
       WHERE p.oid = v_fn AND a.grantee <> p.proowner
         AND NOT (COALESCE(r.rolname, 'PUBLIC') = 'app_user' AND p.prosecdef)
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s', v_fn, v_grantee);
    END LOOP;
  END LOOP;
END $$;

-- ── 4. Definer registry (930): after the owner is set (the hash covers it) ────
INSERT INTO public.app_definer_reviews (signature, writes, body_md5)
SELECT v.sig, v.writes, public.app_definer_hash(v.fn::regprocedure)
  FROM (VALUES
    ('payroll_run_set_calculated(uuid,uuid,numeric,numeric,numeric,numeric,numeric,numeric,integer,text,integer)',
     'public.payroll_run_set_calculated(uuid, uuid, numeric, numeric, numeric, numeric, numeric, numeric, integer, text, integer)',
     'payroll_run_headers: one draft or calculated run of the session company to calculated, with its totals, preparer (the caller or the run creator), calculation version and stamps; for a signed-in owner, admin or manager (payroll_run_status_assert_caller); nothing else'),
    ('payroll_run_approve(uuid,uuid,text,text)', 'public.payroll_run_approve(uuid, uuid, text, text)',
     'payroll_run_headers: one draft or calculated run (or approved with no journal) of the session company to approved, with approved_by (the caller, or the decider of its approved pay_run request for this plan hash), approval stamps and plan hashes; reads approval_requests; for a signed-in owner, admin or manager; nothing else'),
    ('payroll_run_reopen(uuid,uuid)', 'public.payroll_run_reopen(uuid, uuid)',
     'payroll_run_headers: one approved run of the session company back to calculated, approval stamps cleared, the approval it ends added to approval_history (999x guard still binds); for a signed-in owner, admin or manager; nothing else'),
    ('payroll_run_mark_paid(uuid,uuid,text,text,date)', 'public.payroll_run_mark_paid(uuid, uuid, text, text, date)',
     'payroll_run_headers: one approved run (approval on record) of the session company to paid, with paid_by (the caller), reference and date; 1053''s evidence trigger still binds; for a signed-in owner, admin or manager; nothing else'),
    ('payroll_run_cancel_off_cycle(uuid,uuid,text)', 'public.payroll_run_cancel_off_cycle(uuid, uuid, text)',
     'payroll_run_headers: one never-approved off-cycle draft or calculated run of the session company with no lines to cancelled, totals zeroed, cancelled_by (the caller); reads directive uses, directive payments, loan payments, lines; for a signed-in owner, admin or manager; nothing else'),
    ('payroll_run_reset_off_cycle_draft(uuid,uuid)', 'public.payroll_run_reset_off_cycle_draft(uuid, uuid)',
     'payroll_run_headers: one off-cycle bonus draft or calculated run of the session company with no lines and no pending request back to draft, totals zeroed; for a signed-in owner, admin or manager; nothing else'),
    ('payroll_run_delete_draft(uuid,uuid)', 'public.payroll_run_delete_draft(uuid, uuid)',
     'payroll_run_headers: DELETE of one draft of the session company never calculated, approved or put up for approval (1054 delete rules still bind); for a signed-in owner, admin or manager; nothing else'),
    ('payroll_run_cancel_regular(uuid,uuid)', 'public.payroll_run_cancel_regular(uuid, uuid)',
     'payroll_run_headers: DELETE of one calculated regular run of the session company with no approval evidence, lines, deductions, bank files, payslip deliveries or open request (1054 delete rules still bind); for a signed-in owner, admin or manager; nothing else')
  ) AS v(sig, fn, writes)
ON CONFLICT (signature) DO UPDATE SET writes = EXCLUDED.writes, body_md5 = EXCLUDED.body_md5;

-- ── 5. The halts: refuse to ship it any other way ────────────────────────────
DO $$
DECLARE
  d record;
  v_n int := 0;
BEGIN
  FOR d IN
    SELECT p.oid, p.oid::regprocedure::text AS fn, p.prosecdef, p.proconfig, p.prosrc, pg_get_userbyid(p.proowner) AS owner,
           (p.proname LIKE 'payroll\_run\_status\_%') AS helper
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname IN (
       'payroll_run_set_calculated', 'payroll_run_approve', 'payroll_run_reopen', 'payroll_run_mark_paid',
       'payroll_run_cancel_off_cycle', 'payroll_run_reset_off_cycle_draft', 'payroll_run_delete_draft',
       'payroll_run_cancel_regular', 'payroll_run_status_caller_bypasses', 'payroll_run_status_assert_caller',
       'payroll_run_status_definer_enter')
  LOOP
    v_n := v_n + 1;
    IF d.owner <> 'migration_admin' THEN
      RAISE EXCEPTION '1063: % is owned by %, not migration_admin', d.fn, d.owner;
    END IF;
    IF d.proconfig[array_upper(d.proconfig, 1)] IS DISTINCT FROM 'search_path=pg_catalog, public, pg_temp' THEN
      RAISE EXCEPTION '1063: % must pin search_path with pg_temp last', d.fn;
    END IF;
    IF has_function_privilege('public', d.oid, 'EXECUTE') THEN
      RAISE EXCEPTION '1063: PUBLIC can execute %', d.fn;
    END IF;
    IF d.helper THEN
      IF d.prosecdef OR has_function_privilege('app_user', d.oid, 'EXECUTE') THEN
        RAISE EXCEPTION '1063: helper % must be SECURITY INVOKER and not executable by app_user', d.fn;
      END IF;
    ELSE
      IF NOT d.prosecdef OR NOT has_function_privilege('app_user', d.oid, 'EXECUTE')
         OR strpos(d.prosrc, 'v_was text := public.payroll_run_status_definer_enter();') = 0
         OR strpos(d.prosrc, 'set_config(''app.payroll_run_status_definer'', COALESCE(v_was, ''''), true)') = 0 THEN
        RAISE EXCEPTION '1063: % must be SECURITY DEFINER, executable by app_user, and mark itself with payroll_run_status_definer_enter', d.fn;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.app_definer_reviews r
                      WHERE r.signature = d.oid::regprocedure::text AND r.body_md5 = public.app_definer_hash(d.oid)) THEN
        RAISE EXCEPTION '1063: % has no app_definer_reviews row holding its hash', d.fn;
      END IF;
    END IF;
  END LOOP;
  IF v_n <> 11 THEN
    RAISE EXCEPTION '1063: expected 11 functions (8 definers, 3 helpers), found %', v_n;
  END IF;
  IF NOT has_table_privilege('migration_admin', 'public.company_users', 'SELECT')
     OR NOT has_table_privilege('migration_admin', 'public.gl_journal_entries', 'SELECT') THEN
    RAISE EXCEPTION '1063: migration_admin cannot read company_users or the journals (the definers and 1053''s trigger do)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'migration_admin' AND (rolbypassrls OR rolsuper)) THEN
    RAISE EXCEPTION '1063: migration_admin must bypass RLS (payroll_run_headers forces it)';
  END IF;
  -- Expand only: app_user still writes the table directly until AD2.
  IF NOT has_table_privilege('app_user', 'public.payroll_run_headers', 'UPDATE') THEN
    RAISE EXCEPTION '1063: app_user lost UPDATE on payroll_run_headers (AD1 revokes nothing)';
  END IF;
END $$;

DO $$
DECLARE v text;
BEGIN
  FOR v IN SELECT x FROM public.app_pool_reach_violations() AS x WHERE x ~ 'payroll_run' ORDER BY 1 LOOP
    RAISE EXCEPTION '1063: %', v;
  END LOOP;
END $$;
