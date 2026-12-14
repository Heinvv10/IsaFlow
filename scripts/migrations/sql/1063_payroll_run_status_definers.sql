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
--     payroll_run_delete_draft        a draft never calculated, approved or put up for approval, no loan instalment -> deleted
--     payroll_run_cancel_regular      a calculated regular run with no approval evidence, lines or unreversed loan
--                                     instalment -> deleted (payroll_loan_payments.run_id is ON DELETE SET NULL: an
--                                     instalment left behind would be orphaned, not removed)
--   Each writes exactly what the service's own statement wrote before (census, by statement, in the PR body).
--   approved_taxed_employees is not written by payroll_run_reopen: reopenPayrollRun sets it in a separate statement
--   just before (it is built from lineRemunerationBeforeDeductionsSql, which has one TypeScript source), and AD2
--   leaves that column with app_user.
--
--   Checks in SQL, before any write, in every definer (helpers below; none is executable by an app role):
--     the caller: the JWT subject (auth.uid()) is set, the company is the session company (app.current_company_id()),
--       and the subject is an owner, admin or manager of it (withWriteAccess's DEFAULT_WRITE_ROLES: every route and
--       MCP tool that reaches these writes is behind it; census in the PR), the stored role read as normalizeCompanyRole
--       reads it; the two cancels owner or admin only, as their route. PR001 forged caller/company/actor, PR002 role. A caller that bypasses RLS (a script, a migration, a fixture as the table owner: 872's exemption)
--       skips the caller checks only;
--     an actor column the caller names (prepared_by, approved_by, paid_by, cancelled_by) is the caller (compared with
--       IS DISTINCT FROM, so a missing session user never matches, whatever the helper does), except:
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
-- THE HELPERS ARE PINNED. The caller checks and the marker are SECURITY INVOKER helpers, the session company is 348's
--   app.current_company_id(), and the triggers' trust is 999x's payroll_run_trusted_restore: 930's registry hashed
--   definers only, so a later migration could gut any of them with every definer's hash intact. Each of the five gets an
--   app_definer_reviews row, and app_pool_reach_violations() (1010d's, redefined here with one arm added) reports a
--   registered SECURITY INVOKER function changed since its row. auth.uid() is trusted too but not registered: it is
--   Supabase's (GoTrue's schema), and an auth-schema upgrade would fail every deploy until someone re-hashed it.
--
-- BOUNDARY (872's): the caller checks read request.jwt.claims and app.current_company_id, ordinary GUCs; raw SQL as
--   app_user can set them, or RESET ROLE from the login. This binds application code paths that did not choose their
--   own claims or role, not an attacker already running SQL (N3). For the same reason suspension, company standing,
--   approve_withheld and the per-module permissions stay with the TypeScript gates (withAuth, withPayrollModule,
--   withPayrollDetailAccess): re-deriving them here binds nothing an attacker in raw SQL could not set around.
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
--     'payroll_run_cancel_regular(uuid,uuid)', 'payroll_run_status_assert_caller(uuid,text)',
--     'payroll_run_status_caller_bypasses()', 'payroll_run_status_definer_enter()', 'payroll_run_trusted_restore(regclass)');
--   DELETE FROM public.app_definer_reviews WHERE signature = 'app.current_company_id()';
--   (the last five of those rows are the helpers 4b pins; leaving them would only keep pinning functions that still exist)
--   Then re-run 999x's CREATE OR REPLACE of payroll_run_trusted_restore (the body without the GUC clause), and 1010d's
--   CREATE OR REPLACE of app_pool_reach_violations() (4c's copy of it without the reviewed-helper arm). Rows first: while
--   its row and the arm both stand, the restored payroll_run_trusted_restore is reported as a changed helper.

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
  IF p_actor IS NOT NULL AND pg_catalog.lower(p_actor) IS DISTINCT FROM pg_catalog.lower(v_uid) THEN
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
     AND pg_catalog.lower(p_prepared_by) IS DISTINCT FROM pg_catalog.lower(auth.uid()) -- NULL-safe: no session user never matches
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
     AND pg_catalog.lower(p_approved_by) IS DISTINCT FROM pg_catalog.lower(auth.uid()) -- NULL-safe: no session user never matches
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
  -- The cancel route is owner or admin only (pages/api/payroll/runs/[id]/cancel.ts); a manager passes the common check.
  IF NOT public.payroll_run_status_caller_bypasses() AND NOT EXISTS (
       SELECT 1 FROM public.company_users cu
        WHERE cu.company_id = p_company AND cu.user_id = NULLIF(auth.uid(), '') AND cu.role::text IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'Only an owner or admin can cancel a pay run.' USING ERRCODE = 'PR002';
  END IF;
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
     OR EXISTS (SELECT 1 FROM public.payroll_loan_payments p WHERE p.run_id = p_run)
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
  -- The cancel route is owner or admin only (pages/api/payroll/runs/[id]/cancel.ts); a manager passes the common check.
  IF NOT public.payroll_run_status_caller_bypasses() AND NOT EXISTS (
       SELECT 1 FROM public.company_users cu
        WHERE cu.company_id = p_company AND cu.user_id = NULLIF(auth.uid(), '') AND cu.role::text IN ('owner', 'admin')) THEN
    RAISE EXCEPTION 'Only an owner or admin can cancel a pay run.' USING ERRCODE = 'PR002';
  END IF;
  SELECT h.* INTO v FROM public.payroll_run_headers h WHERE h.id = p_run AND h.company_id = p_company FOR UPDATE;
  IF NOT FOUND OR v.run_kind <> 'regular' OR v.status <> 'calculated' OR v.journal_entry_id IS NOT NULL
     OR num_nonnulls(v.approved_at, v.approval_grandfathered_at, v.approval_evidence_at, v.reopened_at,
                     v.lines_confirmed_at, v.paid_at) > 0
     OR NOT COALESCE(isempty(v.approval_history), true)
     OR EXISTS (SELECT 1 FROM public.payroll_run_lines l WHERE l.run_id = p_run)
     OR EXISTS (SELECT 1 FROM public.payroll_loan_payments p WHERE p.run_id = p_run) -- not reversed (the service deletes each it reverses)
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
     'payroll_run_headers: one never-approved off-cycle draft or calculated run of the session company with no lines to cancelled, totals zeroed, cancelled_by (the caller); reads directive uses, directive payments, loan payments, lines; for a signed-in owner or admin; nothing else'),
    ('payroll_run_reset_off_cycle_draft(uuid,uuid)', 'public.payroll_run_reset_off_cycle_draft(uuid, uuid)',
     'payroll_run_headers: one off-cycle bonus draft or calculated run of the session company with no lines and no pending request back to draft, totals zeroed; for a signed-in owner, admin or manager; nothing else'),
    ('payroll_run_delete_draft(uuid,uuid)', 'public.payroll_run_delete_draft(uuid, uuid)',
     'payroll_run_headers: DELETE of one draft of the session company never calculated, approved or put up for approval, with no lines or loan instalments (1054 delete rules still bind); for a signed-in owner, admin or manager; nothing else'),
    ('payroll_run_cancel_regular(uuid,uuid)', 'public.payroll_run_cancel_regular(uuid, uuid)',
     'payroll_run_headers: DELETE of one calculated regular run of the session company with no approval evidence, lines, loan instalments, deductions, bank files, payslip deliveries or open request (1054 delete rules still bind); for a signed-in owner or admin; nothing else')
  ) AS v(sig, fn, writes)
ON CONFLICT (signature) DO UPDATE SET writes = EXCLUDED.writes, body_md5 = EXCLUDED.body_md5;

-- ── 4b. The helpers the definers trust are pinned too (security review of #1974, L1) ──
-- The caller checks and the marker live in SECURITY INVOKER helpers, the session company in 348's app.current_company_id(),
-- and the triggers' trust in 999x's payroll_run_trusted_restore: a later CREATE OR REPLACE that guts any of them would leave every definer's hash intact. So
-- they get rows too, and app_pool_reach_violations() (below) reports a registered SECURITY INVOKER function whose
-- definition no longer matches its row, as it does a changed definer.
INSERT INTO public.app_definer_reviews (signature, writes, body_md5)
SELECT v.sig, v.writes, public.app_definer_hash(v.fn::regprocedure)
  FROM (VALUES
    ('payroll_run_status_assert_caller(uuid,text)', 'public.payroll_run_status_assert_caller(uuid, text)',
     'nothing (SECURITY INVOKER helper of the 1063 definers: the session user, session company, actor and write role check)'),
    ('payroll_run_status_caller_bypasses()', 'public.payroll_run_status_caller_bypasses()',
     'nothing (SECURITY INVOKER helper of the 1063 definers: whether the calling role bypasses RLS)'),
    ('payroll_run_status_definer_enter()', 'public.payroll_run_status_definer_enter()',
     'the transaction-local setting app.payroll_run_status_definer only (SECURITY INVOKER helper of the 1063 definers: the marker)'),
    ('payroll_run_trusted_restore(regclass)', 'public.payroll_run_trusted_restore(regclass)',
     'nothing (SECURITY INVOKER: whether the payroll_run_headers triggers stand aside; never inside a 1063 definer)'),
    ('app.current_company_id()', 'app.current_company_id()',
     'nothing (SECURITY INVOKER, 348: the session company every 1063 definer and RLS policy reads)')
  ) AS v(sig, fn, writes)
ON CONFLICT (signature) DO UPDATE SET writes = EXCLUDED.writes, body_md5 = EXCLUDED.body_md5;

-- ── 4c. app_pool_reach_violations() checks the registered helpers ─────────────
-- 1010d's definition, every rule of 920-1010d kept as it is, plus one arm: a registered SECURITY INVOKER function whose
-- definition (or owner) changed since its row. A migration that changes this function again keeps it.
CREATE OR REPLACE FUNCTION public.app_pool_reach_violations()
RETURNS SETOF text
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH reach AS (
    SELECT r.oid, r.rolname FROM pg_catalog.pg_roles r
     WHERE (pg_catalog.to_regrole('isaflow_app') IS NOT NULL AND pg_catalog.pg_has_role('isaflow_app', r.oid, 'MEMBER'))
        OR (pg_catalog.to_regrole('isaflow_service') IS NOT NULL AND pg_catalog.pg_has_role('isaflow_service', r.oid, 'MEMBER'))
  ),
  -- 930 (and 932, 936, 937, 945, 946, 1010d): per table, the columns an app role may still INSERT or UPDATE, and
  -- whether it may read and DELETE. Every other column privilege, DELETE where
  -- not allowed, and TRUNCATE anywhere, is a violation.
  rules (tbl, may_insert, may_update, may_read, may_delete) AS (VALUES
    ('public.company_invitations',        '{}'::text[], '{}'::text[],                    true,  true),
    ('public.company_users',              '{}',         '{}',                            true,  false),
    ('public.personal_access_tokens',     '{}',         '{last_used_at,last_used_ip}',   true,  true),
    ('public.oauth_apps',                 '{}',         '{}',                            true,  true),
    ('public.oauth_authorisation_codes',  '{}',         '{}',                            true,  true),
    ('public.oauth_authorisations',       '{}',         '{last_used_at,last_used_ip}',   true,  true),
    ('public.capture_api_keys',           '{}',         '{last_used_at}',                true,  true),
    ('public.auth_password_reset_tokens', '{}',         '{}',                            false, false),
    ('public.password_reset_tokens',      '{}',         '{}',                            false, false),
    ('public.admin_impersonation_stash',  '{}',         '{}',                            false, false),
    ('public.matview_refresh_state',      '{}',         '{}',                            false, false),
    ('public.app_definer_reviews',        '{}',         '{}',                            false, false),
    ('public.waitlist_signups',
     '{name,email,signup_type,company_name,practice_name,phone,annual_turnover_cents,ip,user_agent}',
                                                        '{}',                            false, false),
    -- 932: bureaus, their members and their client links are read-only to the app pools.
    ('public.bureaus',                    '{}',         '{}',                            true,  false),
    ('public.bureau_users',               '{}',         '{}',                            true,  false),
    ('public.bureau_companies',           '{}',         '{}',                            true,  false),
    ('public.bureau_audit_log',           '{}',         '{}',                            false, false),
    -- 936: a company's standing and billing columns are not among them (the header).
    ('public.companies',                  '{}',
     '{
      name,trading_name,registration_number,vat_number,tax_number,address_line1,address_line2,city,
      province,postal_code,country,phone,email,website,logo_url,bank_name,bank_account_number,
      bank_branch_code,bank_account_type,financial_year_start,vat_period,default_currency,
      updated_at,logo_data,lockdown_enabled,lockdown_date,vat_system_type,entity_type,registered_name,
      tax_office,contact_name,fax,mobile,physical_address_line1,physical_address_line2,physical_city,
      physical_province,physical_postal_code,tax_practitioner_reg_number,tax_practitioner_name,
      sars_contact_first_name,sars_contact_last_name,sars_contact_capacity,sars_contact_number,
      sars_contact_telephone,logo_position,logo_on_emails,logo_on_portal,rounding_type,round_to_nearest,
      qty_decimal_places,value_decimal_places,hours_decimal_places,cost_price_decimal_places,
      selling_price_decimal_places,currency_symbol,date_format,email_use_for_communication,email_always_cc,
      email_use_service_from,warn_duplicate_customer_ref,warn_duplicate_supplier_inv,
      display_inactive_customers_processing,display_inactive_suppliers_processing,
      display_inactive_customers_reports,display_inactive_suppliers_reports,use_inclusive_processing,
      use_account_default_line_type,warn_item_qty_below_zero,block_item_qty_below_zero,warn_item_cost_zero,
      warn_item_selling_below_cost,display_inactive_items_processing,display_inactive_items_reports,
      sales_orders_reserve_qty,display_inactive_bundles,ageing_monthly,ageing_based_on,
      vat_period_alignment,industry,business_structure,social_facebook,social_linkedin,social_x,
      functional_currency,aging_basis,aging_period_type,aging_bucket1_days,aging_bucket2_days,
      aging_bucket3_days,invoice_email_subject,invoice_email_body,quote_email_subject,quote_email_body,
      statement_email_subject,statement_email_body,decimal_separator,thousands_separator,decimal_places,
      invoice_logo_position,rounding_method,invoice_email_signature,quote_email_signature,
      statement_email_signature,credit_note_email_signature,sales_order_email_signature,
      recurring_invoice_email_signature,credit_note_email_subject,credit_note_email_body,
      sales_order_email_subject,sales_order_email_body,recurring_invoice_email_subject,
      recurring_invoice_email_body,portal_display_name,portal_tagline,portal_mode,
      portal_show_account_balance,portal_show_transaction_history,portal_allow_payments,
      portal_payment_instructions,portal_welcome_message,portal_primary_color,invoice_layout,quote_layout,
      statement_layout,netcash_service_key,netcash_payouts_key,netcash_enabled,paye_reference_number,
      sdl_reference_number,uif_reference_number,sic7_code,employee_count_beginning,employee_count_end,
      shareholder_count,all_shareholders_are_directors,nature_of_business,registered_address,
      chase_auto_send_enabled,chase_grace_days,whatsapp_chase_enabled,sars_km_rate,
      share_anonymised_signals,annual_turnover_cents,primary_color,idle_timeout_minutes,
      client_query_whatsapp,cipc_annual_return_submitted,cipc_annual_return_submitted_at,
      require_project_on_cos,onboarding_request_key
     }',
                                                                                     true,  false),
    -- 937: portal, share-link, audit-portal, capture-routing and bank-feed
    -- credentials are written on migration_admin only; the stamps a bearer's
    -- use writes stay.
    ('public.portal_magic_links',         '{}',         '{}',                            false, false),
    ('public.portal_contacts',            '{}',         '{}',                            true,  true),
    ('public.portal_access',              '{}',         '{}',                            true,  true),
    ('public.share_links',                '{}',         '{view_count,last_viewed_at}',   true,  true),
    ('public.audit_portal_sessions',      '{}',         '{last_used_at,use_count}',      true,  true),
    ('public.capture_whatsapp_claims',    '{}',         '{}',                            true,  true),
    ('public.capture_inboxes',            '{}',         '{}',                            true,  true),
    ('public.bank_feed_connections',      '{}',
     '{last_sync_at,last_success_at,last_sync_status,last_sync_error,updated_at,last_scraper_version,scraper_version}',
                                                                                         true,  true)
,
    -- 945: billing. What a plan, bundle or flag gives, which plan a company
    -- is on, its charges and mandate, and its Flows are read-only to the app
    -- pools; the writes run on migration_admin or platform_admin.
    ('public.plans',                         '{}', '{}', true,  false),
    ('public.plan_features',                 '{}', '{}', true,  false),
    ('public.feature_flags',                 '{}', '{}', true,  false),
    ('public.company_feature_overrides',     '{}', '{}', true,  false),
    ('public.flow_bundles',                  '{}', '{}', true,  false),
    ('public.flow_wallet',                   '{}', '{}', true,  false),
    ('public.flow_ledger',                   '{}', '{}', true,  false),
    ('public.flow_purchases',                '{}', '{}', true,  false),
    ('public.subscriptions',                 '{}', '{}', true,  false),
    ('public.subscription_charges',          '{}', '{}', true,  false),
    ('public.subscription_mandates',         '{}', '{}', true,  false),
    -- 945: a payment request's link is written once, at insert.
    ('public.paystack_payment_requests',
     '{id,company_id,purpose,customer_invoice_id,subscription_charge_id,flow_purchase_id,paystack_reference,paystack_access_code,paystack_transaction_id,authorization_url,amount_cents,currency,status,failure_reason,channel,payer_name,payer_email,created_at,updated_at,completed_at,mandate_id,portal_payment_link_id}',
     '{status,completed_at,paystack_transaction_id,channel,failure_reason,paystack_access_code,authorization_url,updated_at}',
                                                                  true,  false),
    -- 946: a company's outbound routes, stamps included, are written on
    -- migration_admin only; the app pools read them.
    ('public.webhook_endpoints',       '{}', '{}', true,  false),
    ('public.imap_mirror_connections', '{}', '{}', true,  false),
    ('public.sent_mirror_connections', '{}', '{}', true,  false),
    -- 1010d: a member's per-module permissions are written on migration_admin only (the write guard of 1010b stays as a second layer).
    ('public.company_user_permissions', '{}', '{}', true,  false)
  ),
  -- 937: columns no app role may read on a table it otherwise reads.
  unreadable (tbl, col) AS (VALUES
    ('public.portal_access', 'password_hash'),
    -- 945: what a charge or an auto top-up is made with.
    ('public.flow_wallet', 'payment_method_token'),
    ('public.subscription_mandates', 'paystack_authorization_code'),
    ('public.subscription_mandates', 'paystack_customer_code'),
    ('public.subscription_mandates', 'paystack_subscription_code'),
    ('public.subscription_mandates', 'paystack_email_token'),
    ('public.subscription_charges', 'paystack_authorization_code'),
    ('public.paystack_payment_requests', 'paystack_authorization_code'),
    ('public.paystack_payment_requests', 'paystack_customer_code')
  ),
  ruled AS (
    SELECT pg_catalog.to_regclass(r.tbl) AS rel, r.* FROM rules r WHERE pg_catalog.to_regclass(r.tbl) IS NOT NULL
  )
  SELECT pg_catalog.format('%s (reachable from an app pool login) can %s users.email', reach.rolname, p.priv)
    FROM reach CROSS JOIN (VALUES ('INSERT'), ('UPDATE')) p(priv)
   WHERE pg_catalog.has_column_privilege(reach.oid, 'public.users', 'email', p.priv)
  UNION ALL
  SELECT pg_catalog.format('%s (reachable from an app pool login) can %s auth_email_verification_tokens', reach.rolname, p.priv)
    FROM reach CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) p(priv)
   -- SELECT, INSERT and UPDATE can also be granted per column: count those.
   WHERE CASE WHEN p.priv IN ('SELECT', 'INSERT', 'UPDATE')
              THEN pg_catalog.has_any_column_privilege(reach.oid, pg_catalog.to_regclass('public.auth_email_verification_tokens'), p.priv)
              ELSE pg_catalog.has_table_privilege(reach.oid, pg_catalog.to_regclass('public.auth_email_verification_tokens'), p.priv) END
  UNION ALL
  SELECT pg_catalog.format('%s (reachable from an app pool login) can SELECT the materialized view %s', reach.rolname, c.oid::regclass)
    FROM reach
   CROSS JOIN pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind = 'm' AND n.nspname IN ('public', 'auth', 'app', 'platform_shared')
     AND pg_catalog.has_any_column_privilege(reach.oid, c.oid, 'SELECT')
  UNION ALL
  -- has_column_privilege counts table-level grants, PUBLIC and inherited roles.
  SELECT pg_catalog.format('%s (reachable from an app pool login) can %s %s.%s', reach.rolname, p.priv, ruled.rel, a.attname)
    FROM reach
   CROSS JOIN ruled
    JOIN pg_catalog.pg_attribute a ON a.attrelid = ruled.rel AND a.attnum > 0 AND NOT a.attisdropped
   CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('SELECT')) p(priv)
   WHERE CASE p.priv WHEN 'INSERT' THEN NOT (a.attname::text = ANY (ruled.may_insert))
                     WHEN 'UPDATE' THEN NOT (a.attname::text = ANY (ruled.may_update))
                     ELSE NOT ruled.may_read END
     AND pg_catalog.has_column_privilege(reach.oid, ruled.rel, a.attnum, p.priv)
  UNION ALL
  SELECT pg_catalog.format('%s (reachable from an app pool login) can %s %s', reach.rolname, p.priv, ruled.rel)
    FROM reach
   CROSS JOIN ruled
   CROSS JOIN (VALUES ('DELETE'), ('TRUNCATE')) p(priv)
   WHERE (p.priv = 'TRUNCATE' OR NOT ruled.may_delete)
     AND pg_catalog.has_table_privilege(reach.oid, ruled.rel, p.priv)
  UNION ALL
  SELECT pg_catalog.format('%s (reachable from an app pool login) can SELECT %s.%s', reach.rolname, u.tbl, u.col)
    FROM reach
   CROSS JOIN unreadable u
   WHERE pg_catalog.to_regclass(u.tbl) IS NOT NULL
     AND pg_catalog.has_column_privilege(reach.oid, pg_catalog.to_regclass(u.tbl), u.col, 'SELECT')
  UNION ALL
  -- 932: TRIGGER on any table. A trigger an app role creates on a table the
  -- migration_admin pool writes (bureau_companies, say) runs its function in
  -- that pool's session, as migration_admin.
  SELECT pg_catalog.format('%s (reachable from an app pool login) can TRIGGER %s', reach.rolname, c.oid::regclass)
    FROM reach
   CROSS JOIN pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   -- Views take INSTEAD OF triggers. A temporary table is its own session's (its
   -- owner holds TRIGGER), and no other session writes it: not a violation, or any
   -- session could stop every deploy with one CREATE TEMP TABLE.
   WHERE c.relkind IN ('r', 'p', 'v', 'f') AND c.relpersistence <> 't'
     AND n.nspname NOT IN ('pg_catalog', 'information_schema')
     AND pg_catalog.has_table_privilege(reach.oid, c.oid, 'TRIGGER')
  UNION ALL
  -- A definer runs as its owner, so no privilege rule sees what it writes.
  SELECT pg_catalog.format('%s is a SECURITY DEFINER function %s app_definer_reviews: review what it writes, then insert or update its row, with public.app_definer_hash(oid), in the migration that %s it',
                           p.oid::regprocedure, CASE WHEN r.signature IS NULL THEN 'not in' ELSE 'changed since its row in' END,
                           CASE WHEN r.signature IS NULL THEN 'creates' ELSE 'changes' END)
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    LEFT JOIN public.app_definer_reviews r ON r.signature = p.oid::regprocedure::text
   WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
     AND r.body_md5 IS DISTINCT FROM public.app_definer_hash(p.oid)
  UNION ALL
  -- 1063: a SECURITY INVOKER function registered because a reviewed definer (or a trigger it must not escape) trusts it.
  SELECT pg_catalog.format('%s is a reviewed helper changed since its row in app_definer_reviews: review it, then update its row, with public.app_definer_hash(oid), in the migration that changes it',
                           p.oid::regprocedure)
    FROM public.app_definer_reviews r
    JOIN pg_catalog.pg_proc p ON p.oid = pg_catalog.to_regprocedure(r.signature)
   WHERE NOT p.prosecdef AND r.body_md5 IS DISTINCT FROM public.app_definer_hash(p.oid)
  UNION ALL
  -- 945: an object an app role creates is found, by an unqualified name, ahead
  -- of the real one: a temporary table outlives its transaction on a pooled
  -- connection, so the next request on it reads (or writes) the attacker's.
  SELECT pg_catalog.format('%s (reachable from an app pool login) can create %s objects in database %s', reach.rolname,
                           CASE p.priv WHEN 'TEMPORARY' THEN 'temporary' ELSE 'schema' END, pg_catalog.current_database())
    FROM reach CROSS JOIN (VALUES ('TEMPORARY'), ('CREATE')) p(priv)
   WHERE pg_catalog.has_database_privilege(reach.oid, pg_catalog.current_database(), p.priv)
  UNION ALL
  SELECT pg_catalog.format('%s (reachable from an app pool login) can CREATE in schema %s', reach.rolname, n.nspname)
    FROM reach
   CROSS JOIN pg_catalog.pg_namespace n
   WHERE n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
     AND pg_catalog.has_schema_privilege(reach.oid, n.oid, 'CREATE')
  UNION ALL
  SELECT pg_catalog.format('%s has no row security', t.tbl)
    FROM (VALUES ('waitlist_signups'), ('bureaus'), ('bureau_users'), ('bureau_companies')) t(tbl)
   WHERE NOT COALESCE((SELECT c.relrowsecurity FROM pg_catalog.pg_class c
                        WHERE c.oid = pg_catalog.to_regclass('public.' || t.tbl)), true)
$$;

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
  IF (SELECT count(*) FROM public.app_definer_reviews r
       WHERE r.signature IN ('payroll_run_status_assert_caller(uuid,text)', 'payroll_run_status_caller_bypasses()',
                             'payroll_run_status_definer_enter()', 'payroll_run_trusted_restore(regclass)', 'app.current_company_id()')
         AND r.body_md5 = public.app_definer_hash(pg_catalog.to_regprocedure(r.signature))) <> 5 THEN
    RAISE EXCEPTION '1063: the five helpers the definers trust must each hold an app_definer_reviews row with its hash';
  END IF;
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

-- Scoped to this file's functions, like 1010d and 1058: the advisory run on production's schema holds no
-- app_definer_reviews rows, so an unscoped 'payroll_run' match reports 999n's payroll_run_final_state(uuid) (and 1054's and
-- 999x's definers), none of which this file creates or changes. The integration gate and the deploy's
-- scripts/check-app-login-roles.ts check every definer.
DO $$
DECLARE v text;
BEGIN
  FOR v IN SELECT x FROM public.app_pool_reach_violations() AS x
            WHERE x ~ '^(public\.)?(payroll_run_(set_calculated|approve|reopen|mark_paid|cancel_off_cycle|reset_off_cycle_draft|delete_draft|cancel_regular|status_caller_bypasses|status_assert_caller|status_definer_enter|trusted_restore)|app\.current_company_id)\('
               OR x LIKE '%reviewed helper%' ORDER BY 1 LOOP
    RAISE EXCEPTION '1063: %', v;
  END LOOP;
END $$;
