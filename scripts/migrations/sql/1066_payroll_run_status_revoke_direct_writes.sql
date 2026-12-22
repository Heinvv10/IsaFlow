-- 1066: wave 7 AD2 (W6 part 2; F14). The runtime role can no longer write a pay run's status or approval_history,
-- rewrite who prepared or approved it, or delete a pay run header, itself: those writes go only through 1063's
-- reviewed SECURITY DEFINER functions. It also cannot insert a run in any state but draft.
--
-- WHAT
--   1. REVOKE UPDATE, DELETE ON payroll_run_headers FROM app_user, then GRANT UPDATE back on exactly the four columns
--      the application writes directly (v_app_writes). A column-level REVOKE alone would change nothing: app_user
--      held UPDATE on the whole table (348), and a table-level grant covers every column (F14). Revoking the
--      table-level privilege also drops any column-level UPDATE of the same grantor, so the column GRANT comes after.
--      app_user keeps SELECT and INSERT. SELECT ... FOR UPDATE / FOR SHARE keeps working: it needs UPDATE on at least
--      one column.
--   2. payroll_run_headers_history_guard (999x) also refuses, for every identity that is not a trusted restore, an
--      INSERT of a run in any status but 'draft', outside the Demo company (exempt from the whole guard as in 999x: its
--      reseed inserts calculated runs as a NOSUPERUSER member of the owner, which is not a trusted restore; the
--      demo-reseed suite runs it so). It also refuses there a created_by other than the signed-in user (auth.uid(),
--      as 1063's caller checks: set_calculated accepts the creator as preparer), and a preparer or approval record
--      (prepared_by, approved_by, approved_at, approved_plan_hash, approval_grandfathered_at, approval_revision), a
--      calculation, confirmation or reopen stamp (calculated_at, calculation_version, lines_confirmed_at, reopened_at)
--      or a cancellation record (cancelled_by, cancelled_at) on a new run. Every app INSERT
--      (payrollRunCreatePeriod.ts:82, payrollOffCycleRun.ts:197, payrollRunHeaders.ts:147) omits status and the
--      approval columns, and sets created_by to the session's user id or NULL; a run reaches every other state only
--      through a definer.
--   3. Drops app_service_delete on the table: it mirrors app_user's DELETE, which step 1 takes away. Dropped here so
--      that it happens in this transaction, under its lock_timeout, and not in the policy sync after the commit.
--
-- THE GRANT IS MINIMAL (security breaker #1993, ruling 2026-12-15). The 1063 definers trust approved_by and
--   prepared_by (actor checks) and the approval record (approved_plan_hash, approval_revision), so app_user must not
--   write any of them directly. The four columns and their only direct writers (identical on the old colour
--   dde603c836, on 5ed3b38db8 and on this head):
--     approved_taxed_employees  payrollRunReopen.ts:133
--     journal_entry_id          payrollApprovalService.ts:144, payrollJournalPostingService.ts:153 and :208
--     updated_at                payrollJournalPostingService.ts:153 and :208
--     approval_plan_hash        payRunApprovalControl.ts:67, payrollRunPrepared.ts:10
--   No SECURITY INVOKER function updates the table (the pg_proc census in w7-ad2-revoke-status-writes). A column added
--   later gets no UPDATE for app_user unless code writes it directly, and then it needs its own explicit GRANT and a
--   census entry (src/modules/accounting/services/payroll/.claude.md).
--   The closing check fails the migration if any role HOLDS OR INHERITS (directly, from PUBLIC, from another grantor,
--   through an INHERIT membership, pg_write_all_data) UPDATE on a column outside the list, DELETE, TRUNCATE, TRIGGER
--   or REFERENCES on the table, or if app_user lacks UPDATE on a column inside it. It does not follow SET ROLE: a
--   NOINHERIT member of the owner, migration_admin or platform_admin can SET ROLE to it and write as it; that
--   membership graph is OWN's step-1 census (accepted limit, breaker #1993 round 3 repro 02), not a halt here, which
--   could stop a release on a role graph nobody has read. Every role in pg_roles is checked (the pools, anon, authenticated, service_role, authenticator,
--   any future one) except: a superuser; the table owner and migration_admin, and roles that inherit either (trusted
--   restore identities by design; the definers write as migration_admin); platform_admin, left to OWN (ruling
--   2026-12-14); and the predefined pg_* roles (a member of one is checked itself). Roles a test creates
--   (w7_ad2_header_writer_*) exist only after the migrations ran, so they never meet this check. Before it, the
--   Supabase API roles (anon, authenticated, service_role, where they exist) lose ALL privileges on the table
--   (ruling 2026-12-15; round 3: INSERT let service_role, which bypasses RLS, write into any tenant, and TRIGGER let it
--   attach a trigger that fires inside every definer). IsaFlow reads and writes the table through its pg pools only
--   (no supabase-js or PostgREST use of it in src/, pages/ or scripts/), so they need none, SELECT included; the halt
--   fails if any of the three keeps any privilege on it.
--
-- WHO STILL WRITES the other columns / DELETEs a header
--   the eight 1063 definers, owned by migration_admin, which holds SELECT, UPDATE, DELETE on the table directly (1063);
--   the table owner and migration_admin members (migrations, scripts such as the Demo reseed); referential actions
--   (companies ON DELETE CASCADE, gl_journal_entries ON DELETE SET NULL / NO ACTION), which run as the table owner;
--   BEFORE triggers that set NEW columns (no column privilege is checked for those); platform_admin, which holds arwd
--   from 352 and runs outside app_user (withPlatformAdmin): left to OWN (ruling, 2026-12-14), not changed here.
--
-- OLD COLOUR. Both colours on production run AD1 (1063) or later, whose six remaining direct header UPDATEs set only
--   the four columns above (census in the PR). Release before AD1 would fail its status writes with 42501: never roll
--   the code back past AD1 without the rollback below.
--
-- LOCKS. GRANT/REVOKE and CREATE OR REPLACE FUNCTION take brief locks. DROP POLICY takes ACCESS EXCLUSIVE on
--   payroll_run_headers, so it comes last; a transaction holding the table longer than lock_timeout fails the
--   migration (rolled back whole; run it again).
--
-- ROLLBACK (by hand; only needed to run code older than AD1):
--   GRANT UPDATE, DELETE ON public.payroll_run_headers TO app_user;
--   -- the guard's draft-only INSERT rule may stay: no release inserts a run in another state.
--   SELECT public.app_service_sync_policies();  -- restores app_service's DELETE policy; app_service_policy_drift()
--                                              -- is then empty (tested in w7-ad2-revoke-status-writes)

SET LOCAL lock_timeout = '5s';

REVOKE UPDATE, DELETE ON public.payroll_run_headers FROM app_user;

-- The Supabase API roles never touch payroll (ruling 2026-12-15, round 3): whatever Supabase's default privileges gave
-- them on this table is revoked, each only where the role exists. A privilege another grantor gave them halts below.
DO $$
DECLARE
  v_role pg_catalog.text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON public.payroll_run_headers FROM %I', v_role);
  END LOOP;
END $$;

DO $$
DECLARE
  v_app_writes pg_catalog.text[] := ARRAY['journal_entry_id', 'updated_at', 'approved_taxed_employees', 'approval_plan_hash'];
  v_columns pg_catalog.text[];
  v_role pg_catalog.text;
  v_owner pg_catalog.oid := (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = 'public.payroll_run_headers'::pg_catalog.regclass);
  v_col pg_catalog.text;
BEGIN
  SELECT pg_catalog.array_agg(a.attname::pg_catalog.text ORDER BY a.attnum) INTO v_columns
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'public.payroll_run_headers'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped;
  IF NOT v_app_writes <@ v_columns THEN
    RAISE EXCEPTION '1066: payroll_run_headers lacks a column the application writes (%): this migration was written for a table that has them',
      ARRAY(SELECT c FROM pg_catalog.unnest(v_app_writes) c WHERE c <> ALL (v_columns));
  END IF;
  EXECUTE pg_catalog.format('GRANT UPDATE (%s) ON public.payroll_run_headers TO app_user',
    (SELECT pg_catalog.string_agg(pg_catalog.quote_ident(c), ', ') FROM pg_catalog.unnest(v_app_writes) c));

  -- Fail closed: a REVOKE by a role that is not the grantor is only a warning, and a privilege can also come from
  -- PUBLIC, another grantor or a membership. has_*_privilege sees every path.
  FOR v_role IN
    SELECT r.rolname FROM pg_catalog.pg_roles r
     WHERE NOT r.rolsuper AND r.rolname !~ '^pg_' AND r.rolname <> 'platform_admin'
       AND NOT pg_catalog.pg_has_role(r.oid, v_owner, 'USAGE')
       AND NOT pg_catalog.pg_has_role(r.oid, 'migration_admin', 'USAGE')
     ORDER BY 1
  LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.payroll_run_headers', 'UPDATE')
       OR pg_catalog.has_table_privilege(v_role, 'public.payroll_run_headers', 'DELETE') THEN
      RAISE EXCEPTION '1066: % can still UPDATE or DELETE payroll_run_headers as a whole', v_role;
    END IF;
    IF pg_catalog.has_table_privilege(v_role, 'public.payroll_run_headers', 'TRUNCATE, TRIGGER, REFERENCES')
       OR pg_catalog.has_any_column_privilege(v_role, 'public.payroll_run_headers', 'REFERENCES') THEN
      RAISE EXCEPTION '1066: % holds TRUNCATE, TRIGGER or REFERENCES on payroll_run_headers', v_role;
    END IF;
    IF v_role IN ('anon', 'authenticated', 'service_role')
       AND (pg_catalog.has_table_privilege(v_role, 'public.payroll_run_headers', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
         OR pg_catalog.has_any_column_privilege(v_role, 'public.payroll_run_headers', 'SELECT, INSERT, UPDATE, REFERENCES')) THEN
      RAISE EXCEPTION '1066: the Supabase API role % keeps a privilege on payroll_run_headers', v_role;
    END IF;
    FOREACH v_col IN ARRAY v_columns LOOP
      IF v_col <> ALL (v_app_writes)
         AND pg_catalog.has_column_privilege(v_role, 'public.payroll_run_headers', v_col, 'UPDATE') THEN
        RAISE EXCEPTION '1066: % can still UPDATE payroll_run_headers.%, which the application never writes directly', v_role, v_col;
      END IF;
    END LOOP;
  END LOOP;
  FOREACH v_col IN ARRAY v_app_writes LOOP
    IF NOT pg_catalog.has_column_privilege('app_user', 'public.payroll_run_headers', v_col, 'UPDATE') THEN
      RAISE EXCEPTION '1066: app_user lacks UPDATE on payroll_run_headers.% (is the migration role its owner?)', v_col;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('app_user', 'public.payroll_run_headers', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('app_user', 'public.payroll_run_headers', 'INSERT') THEN
    RAISE EXCEPTION '1066: app_user lost SELECT or INSERT on payroll_run_headers';
  END IF;
  -- The definers write as migration_admin, which must keep its own grant (1063).
  IF NOT pg_catalog.has_table_privilege('migration_admin', 'public.payroll_run_headers', 'UPDATE')
     OR NOT pg_catalog.has_table_privilege('migration_admin', 'public.payroll_run_headers', 'DELETE') THEN
    RAISE EXCEPTION '1066: migration_admin (owner of the 1063 definers) lacks UPDATE or DELETE on payroll_run_headers';
  END IF;
END $$;

-- 999x's body, plus the draft-only INSERT rule (L1, breaker #1993).
CREATE OR REPLACE FUNCTION public.payroll_run_headers_history_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  co uuid := CASE WHEN TG_OP = 'INSERT' THEN NEW.company_id ELSE OLD.company_id END;
  added tstzmultirange;
BEGIN
  IF public.payroll_run_trusted_restore(TG_RELID) OR co = '00000000-0000-0000-0000-000000000001'::uuid THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  -- A run reaches every state but draft through a 1063 definer (inside one, trusted_restore answers false, and none
  -- inserts). approved / paid keep 999x's refusal below. NULL-safe (the column is NOT NULL anyway).
  IF TG_OP = 'INSERT' AND NEW.status IS DISTINCT FROM 'draft' AND NEW.status NOT IN ('approved', 'paid') THEN
    RAISE EXCEPTION 'payroll_run_headers: a new pay run starts as a draft'
      USING ERRCODE = 'check_violation';
  END IF;
  -- payroll_run_set_calculated accepts the run's creator as its preparer (1063), so a creator is the signed-in user:
  -- the same claim and comparison as 1063's payroll_run_status_assert_caller / set_calculated (auth.uid(), the
  -- request.jwt.claims sub withAuth sets; lower() both sides). NULL (no creator recorded) names nobody and passes.
  IF TG_OP = 'INSERT' AND NEW.created_by IS NOT NULL
     AND pg_catalog.lower(NEW.created_by) IS DISTINCT FROM pg_catalog.lower(NULLIF(auth.uid(), '')) THEN
    RAISE EXCEPTION 'payroll_run_headers: a new pay run is created in the name of the signed-in user only'
      USING ERRCODE = 'check_violation';
  END IF;
  -- The approval record, the preparer and the calculation / confirmation / reopen stamps are written by the 1063
  -- definers and the app's later steps only, never on a new draft (round 3 L2: calculated_at, calculation_version,
  -- lines_confirmed_at, reopened_at). The cancellation record is payroll_run_cancel_off_cycle's.
  IF TG_OP = 'INSERT' AND (NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL OR NEW.approved_plan_hash IS NOT NULL
     OR NEW.approval_grandfathered_at IS NOT NULL OR NEW.prepared_by IS NOT NULL OR NEW.approval_revision IS NOT NULL
     OR NEW.calculated_at IS NOT NULL OR NEW.calculation_version IS NOT NULL OR NEW.lines_confirmed_at IS NOT NULL
     OR NEW.reopened_at IS NOT NULL OR NEW.cancelled_by IS NOT NULL OR NEW.cancelled_at IS NOT NULL) THEN
    RAISE EXCEPTION 'payroll_run_headers: a new pay run carries no preparer, calculation, approval or cancellation record'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.approval_history IS DISTINCT FROM OLD.approval_history THEN
      IF OLD.approval_history IS NOT NULL AND NOT COALESCE(NEW.approval_history @> OLD.approval_history, false) THEN
        RAISE EXCEPTION 'payroll_run_headers: a pay run''s approval history is only added to, never rewritten or cleared'
          USING ERRCODE = 'check_violation';
      END IF;
      -- Null-safe: a NULL status never passes for a transition.
      IF NOT (COALESCE(OLD.status, '') IN ('approved', 'paid') AND COALESCE(NEW.status, '') NOT IN ('approved', 'paid')) THEN
        RAISE EXCEPTION 'payroll_run_headers: a pay run''s approval history grows only when the run is reopened'
          USING ERRCODE = 'check_violation';
      END IF;
      -- The range a reopen adds is the approval it ends: from OLD.approved_at, or unbounded below for a grandfathered
      -- run (no approved_at, approval_grandfathered_at set), as reopenPayrollRun writes it.
      added := NEW.approval_history - COALESCE(OLD.approval_history, '{}'::tstzmultirange);
      IF NOT pg_catalog.isempty(added) AND NOT (
           (OLD.approved_at IS NOT NULL AND NOT pg_catalog.lower_inf(added) AND pg_catalog.lower(added) = OLD.approved_at)
        OR (OLD.approved_at IS NULL AND OLD.approval_grandfathered_at IS NOT NULL AND pg_catalog.lower_inf(added))) THEN
        RAISE EXCEPTION 'payroll_run_headers: a reopen adds the approval it ends, from the run''s approved_at'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.approval_history IS NOT NULL AND NOT pg_catalog.isempty(OLD.approval_history) THEN
      RAISE EXCEPTION 'payroll_run_headers: a pay run that was approved before is not deleted; cancel it instead'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF (NEW.approval_history IS NOT NULL AND NOT pg_catalog.isempty(NEW.approval_history)) OR NEW.status IN ('approved', 'paid') THEN
    RAISE EXCEPTION 'payroll_run_headers: a new pay run starts without an approval history and is not final'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

-- Last: the only ACCESS EXCLUSIVE lock here (LOCKS, above). Without it the runner's app_service_sync_policies() drops
-- this policy after the commit, with no lock_timeout.
DROP POLICY IF EXISTS app_service_delete ON public.payroll_run_headers;
