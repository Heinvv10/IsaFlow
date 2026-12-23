-- 1069 (#1661): supplier bank verification (migration 876) is ON BY DEFAULT.
--
-- WHY
--   A supplier's new or changed bank details need a second person's approval before the supplier can be paid. The
--   gate (ap/supplierBankVerificationGate.ts, in front of eft-generate and netcash/submit, the only two ways money
--   leaves) already enforces exactly that while the company's `supplier_bank_details` approval_enforcement row
--   exists; it was opt-in (no row = off). Ruling (2026-12-23): the safer default, on for new and changed details;
--   existing details stay as they are, no mass un-approval.
--
-- WHAT
--   1. supplier_bank_verification_default_on(company, actor), SECURITY DEFINER (owner: approval_enforcement's
--      owner, which alone may write it since 881): one approval_enforcement row (supplier_bank_details, enabled_by =
--      actor) for a company created in the last 10 minutes; never overwrites, never raises, answers whether it wrote.
--      It writes no baseline (a new company has no suppliers) and no audit_log row (audit_log.user_id references
--      users, and a row there would block deleting that user; 888's capture records the switch in the entity
--      history). EXECUTE: migration_admin (tenant provisioning) and platform_admin (admin create); not app_user,
--      which reaches it only through create_company_with_owner. Registered in 930's app_definer_reviews.
--   2. create_company_with_owner(jsonb): 1058's body verbatim plus one PERFORM of the above. Re-registered (930).
--   3. The backfill, for every company without the row:
--      - switched on (enabled_by 'IsaFlow default-on (1069)');
--      - a company NEVER switched on before (no verification row, no audit 'create' of the switch: the same test as
--        bankVerificationEverOn and approval_enforcement_bank_baseline) gets a `baseline` row, at the current
--        fingerprint, by 'IsaFlow default-on (1069)', for every non-deleted supplier with bank details: those
--        details stay payable, exactly as a first switch-on by a person accepts them. A later change unverifies
--        them (the fingerprint moves) and needs a second person;
--      - a company switched on before and later off gets NO baseline: a supplier changed or created while it was
--        off is unverified and blocked until a second person verifies it (the safer reading: it was never
--        approved). Its details verified while on stay verified.
--      The 876 guard trigger, which only admits a baseline written by a person switching on in the same
--      transaction, is disabled for these INSERTs and re-enabled in the same transaction (the ALTER holds ACCESS
--      EXCLUSIVE on supplier_bank_verifications until COMMIT, so no other session sees it off).
--      No audit_log row per backfilled company: there is no users row to attribute it to.
--
-- NAMED LIMIT: a company switched on here or at creation with no supplier bank details yet has no verification row
-- and no audit 'create' row, so bankVerificationEverOn stays false for it. If an owner later switches it off, details
-- are entered, and someone switches it on again, that switch-on is treated as the first and writes the baseline. It
-- is still a second person's approval: the switcher needs the verifier role and Suppliers Approve, in their own
-- session, and the baseline skips every supplier whose current details the switcher set.
--
-- OWNERS CAN STILL SWITCH IT OFF through the existing path (approval_enforcement_set: own session, authority above
-- the verifier role). That is a deliberate choice of theirs; this migration changes only the default.
--
-- ROLLBACK (by hand, code first). Switch the backfilled companies off again, and drop the backfill's baselines:
--   DELETE FROM public.approval_enforcement WHERE document_type = 'supplier_bank_details'
--      AND enabled_by = 'IsaFlow default-on (1069)';
--   -- supplier_bank_verifications is append-only for every role (876); its baseline rows by
--   -- 'IsaFlow default-on (1069)' are harmless once the company is off and may stay.
--   Restore create_company_with_owner from 1058 (sed the CREATE OR REPLACE block out of 1058 and psql it), update its
--   app_definer_reviews hash, then DROP FUNCTION public.supplier_bank_verification_default_on(uuid, text) and DELETE
--   its app_definer_reviews row.

SET LOCAL lock_timeout = '5s';

-- ── 1. default-on for a new company ─────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.supplier_bank_verification_default_on(p_company uuid, p_actor text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  -- New companies only (never a backfill tool for an existing one), never overwrites, never raises.
  IF p_company IS NULL OR p_actor IS NULL OR p_actor = '' THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.companies c
                  WHERE c.id = p_company AND c.created_at >= pg_catalog.now() - interval '10 minutes') THEN
    RETURN false;
  END IF;
  INSERT INTO public.approval_enforcement AS e (company_id, document_type, enabled_by)
  VALUES (p_company, 'supplier_bank_details', p_actor)
  ON CONFLICT ON CONSTRAINT approval_enforcement_company_type_uq DO NOTHING
  RETURNING e.id INTO v_id;
  RETURN v_id IS NOT NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.supplier_bank_verification_default_on(uuid, text) FROM PUBLIC;
DO $$ BEGIN
  REVOKE ALL ON FUNCTION public.supplier_bank_verification_default_on(uuid, text) FROM app_user;
  GRANT EXECUTE ON FUNCTION public.supplier_bank_verification_default_on(uuid, text) TO migration_admin;
  IF pg_catalog.to_regrole('platform_admin') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.supplier_bank_verification_default_on(uuid, text) TO platform_admin;
  END IF;
  IF pg_catalog.to_regrole('app_service') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.supplier_bank_verification_default_on(uuid, text) FROM app_service;
  END IF;
END $$;

-- The definer runs as its owner, which must be approval_enforcement's owner (881 left INSERT to the owner alone).
DO $$
DECLARE
  v_fn_owner text := (SELECT pg_catalog.pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p
                       WHERE p.oid = 'public.supplier_bank_verification_default_on(uuid, text)'::pg_catalog.regprocedure);
  v_tbl_owner text := (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                        WHERE c.oid = 'public.approval_enforcement'::pg_catalog.regclass);
BEGIN
  IF v_fn_owner <> v_tbl_owner THEN
    EXECUTE pg_catalog.format('ALTER FUNCTION public.supplier_bank_verification_default_on(uuid, text) OWNER TO %I', v_tbl_owner);
  END IF;
END $$;

-- ── 2. create_company_with_owner: 1058's body verbatim plus one PERFORM ─────

CREATE OR REPLACE FUNCTION public.create_company_with_owner(payload jsonb)
  RETURNS public.companies
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = public, pg_temp
AS $$
DECLARE
  caller_id        text := auth.uid();
  is_first_company boolean;
  new_row          public.companies;
BEGIN
  IF caller_id IS NULL OR caller_id = '' THEN
    RAISE EXCEPTION 'create_company_with_owner: not authenticated';
  END IF;

  IF COALESCE(payload->>'name', '') = '' THEN
    RAISE EXCEPTION 'create_company_with_owner: name is required';
  END IF;

  INSERT INTO public.companies (
    name, registered_name, trading_name, registration_number, vat_number, tax_number,
    email, phone, website,
    address_line1, address_line2, city, province, postal_code, country,
    logo_data,
    bank_name, bank_account_number, bank_branch_code, bank_account_type,
    financial_year_start, vat_period, vat_period_alignment, vat_system_type, default_currency
  ) VALUES (
    payload->>'name',
    payload->>'name',
    payload->>'tradingName',
    payload->>'registrationNumber',
    payload->>'vatNumber',
    payload->>'taxNumber',
    payload->>'email',
    payload->>'phone',
    payload->>'website',
    payload->>'addressLine1',
    payload->>'addressLine2',
    payload->>'city',
    payload->>'province',
    payload->>'postalCode',
    COALESCE(payload->>'country', 'South Africa'),
    payload->>'logoData',
    payload->>'bankName',
    payload->>'bankAccountNumber',
    payload->>'bankBranchCode',
    COALESCE(payload->>'bankAccountType', 'current'),
    COALESCE((payload->>'financialYearStart')::int, 3),
    COALESCE(payload->>'vatPeriod', 'bi-monthly'),
    COALESCE(payload->>'vatPeriodAlignment', 'odd'),
    -- A company created as "not registered for VAT" sends vatPeriod='none';
    -- keep vat_system_type in step so the two columns never disagree, because
    -- the AFS accounting-policy notes read vat_system_type.
    COALESCE(
      payload->>'vatSystemType',
      CASE WHEN LOWER(TRIM(COALESCE(payload->>'vatPeriod', ''))) = 'none'
           THEN 'none' ELSE 'invoice' END
    ),
    COALESCE(payload->>'defaultCurrency', 'ZAR')
  ) RETURNING * INTO new_row;

  SELECT NOT EXISTS (
    SELECT 1 FROM public.company_users WHERE user_id = caller_id
  ) INTO is_first_company;

  INSERT INTO public.company_users (company_id, user_id, role, is_default)
  VALUES (new_row.id, caller_id, 'owner', is_first_company);

  -- 1058: the MCP connector is on by default for a new company (its owner is set_by).
  PERFORM public.enable_mcp_connector_default(new_row.id, caller_id::uuid);

  -- 1069 (#1661): supplier bank verification is on by default for a new company (its owner switched it on).
  PERFORM public.supplier_bank_verification_default_on(new_row.id, caller_id);

  -- New: seed the default taxonomy so every workbench/portfolio/AFS feature
  -- has the GL accounts and fiscal periods it expects on day 1.
  PERFORM public.seed_company_default_taxonomy(new_row.id);

  RETURN new_row;
END;
$$;

REVOKE ALL ON FUNCTION public.create_company_with_owner(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_company_with_owner(jsonb) TO app_user, migration_admin;

-- Its owner runs the PERFORM: it must be able to execute the default-on function.
DO $$
DECLARE
  v_owner text := (SELECT pg_catalog.pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p
                    WHERE p.oid = 'public.create_company_with_owner(jsonb)'::pg_catalog.regprocedure);
BEGIN
  EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION public.supplier_bank_verification_default_on(uuid, text) TO %I', v_owner);
END $$;

-- ── 3. the backfill ─────────────────────────────────────────────────────────

DO $$
DECLARE
  c record;
  v_actor CONSTANT text := 'IsaFlow default-on (1069)';
  v_n integer;
  v_companies integer := 0;
  v_baselined integer := 0;
BEGIN
  ALTER TABLE public.supplier_bank_verifications DISABLE TRIGGER supplier_bank_verification_guard;
  FOR c IN
    SELECT co.id,
           (EXISTS (SELECT 1 FROM public.supplier_bank_verifications v WHERE v.company_id = co.id)
            OR EXISTS (SELECT 1 FROM public.audit_log a WHERE a.company_id = co.id AND a.entity_type = 'approval_enforcement'
                         AND a.entity_ref = 'supplier_bank_details' AND a.action = 'create')) AS on_before
      FROM public.companies co
     WHERE NOT EXISTS (SELECT 1 FROM public.approval_enforcement ae
                        WHERE ae.company_id = co.id AND ae.document_type = 'supplier_bank_details')
     ORDER BY co.id
  LOOP
    v_n := 0;
    IF NOT c.on_before THEN
      INSERT INTO public.supplier_bank_verifications (company_id, supplier_id, fingerprint, kind, verified_by)
      SELECT s.company_id, s.id,
             public.supplier_bank_fingerprint(s.bank_name, s.bank_account_number, s.bank_branch_code, s.bank_account_type,
                                              s.bank_account_holder),
             'baseline', v_actor
        FROM public.suppliers s
       WHERE s.company_id = c.id AND s.deleted_at IS NULL
         AND public.supplier_bank_details_present(s.bank_name, s.bank_account_number, s.bank_branch_code,
                                                  s.bank_account_type, s.bank_account_holder)
       ORDER BY s.id;
      GET DIAGNOSTICS v_n = ROW_COUNT;
    END IF;
    INSERT INTO public.approval_enforcement (company_id, document_type, enabled_by)
    VALUES (c.id, 'supplier_bank_details', v_actor);
    v_companies := v_companies + 1;
    v_baselined := v_baselined + v_n;
  END LOOP;
  ALTER TABLE public.supplier_bank_verifications ENABLE TRIGGER supplier_bank_verification_guard;
  RAISE NOTICE '1069: supplier bank verification switched on for % companies; % supplier bank details accepted as the baseline',
    v_companies, v_baselined;
END $$;

-- ── definer registry (930) ──────────────────────────────────────────────────

INSERT INTO public.app_definer_reviews (signature, writes, body_md5)
SELECT v.signature, v.writes, public.app_definer_hash(v.fn::regprocedure)
  FROM (VALUES
    ('create_company_with_owner(jsonb)', 'public.create_company_with_owner(jsonb)',
     'a NEW company, with its caller as owner (company_users); since 1058 also that new company''s mcp_connector override (enabled, default_new_company) through enable_mcp_connector_default; since 1069 its supplier_bank_details approval_enforcement row through supplier_bank_verification_default_on; grants nothing over an existing one'),
    ('supplier_bank_verification_default_on(uuid,text)', 'public.supplier_bank_verification_default_on(uuid, text)',
     'approval_enforcement: one supplier_bank_details row for a company created in the last 10 minutes, never overwriting; switches a control ON only (never off, no baseline, no verification, no audit_log row); nothing for an older company')
  ) AS v(signature, fn, writes)
ON CONFLICT (signature) DO UPDATE SET writes = EXCLUDED.writes, body_md5 = EXCLUDED.body_md5;

-- ── the halts ───────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_fn CONSTANT text := 'public.supplier_bank_verification_default_on(uuid, text)';
  v_missing bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = v_fn::regprocedure
                  AND p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']) THEN
    RAISE EXCEPTION '1069: % is not a SECURITY DEFINER with a pinned search_path', v_fn;
  END IF;
  IF pg_catalog.has_function_privilege('public', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION '1069: PUBLIC can execute %', v_fn;
  END IF;
  IF pg_catalog.has_function_privilege('app_user', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION '1069: app_user can execute % (it reaches it only through create_company_with_owner)', v_fn;
  END IF;
  IF NOT pg_catalog.has_function_privilege('migration_admin', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION '1069: migration_admin (tenant provisioning) cannot execute %', v_fn;
  END IF;
  IF pg_catalog.to_regrole('platform_admin') IS NOT NULL AND NOT pg_catalog.has_function_privilege('platform_admin', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION '1069: platform_admin (admin create) cannot execute %', v_fn;
  END IF;
  IF NOT pg_catalog.has_table_privilege((SELECT pg_catalog.pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p
                                           WHERE p.oid = v_fn::regprocedure), 'public.approval_enforcement', 'INSERT')
     OR NOT pg_catalog.has_table_privilege((SELECT pg_catalog.pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p
                                              WHERE p.oid = v_fn::regprocedure), 'public.companies', 'SELECT') THEN
    RAISE EXCEPTION '1069: the owner of % cannot INSERT approval_enforcement or SELECT companies', v_fn;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
              WHERE t.tgrelid = 'public.supplier_bank_verifications'::regclass
                AND t.tgname = 'supplier_bank_verification_guard' AND t.tgenabled <> 'O') THEN
    RAISE EXCEPTION '1069: the 876 guard on supplier_bank_verifications is not enabled';
  END IF;
  SELECT pg_catalog.count(*) INTO v_missing FROM public.companies co
   WHERE NOT EXISTS (SELECT 1 FROM public.approval_enforcement ae
                      WHERE ae.company_id = co.id AND ae.document_type = 'supplier_bank_details');
  IF v_missing > 0 THEN
    RAISE EXCEPTION '1069: % companies are still without supplier bank verification', v_missing;
  END IF;
  IF EXISTS (SELECT 1 FROM public.app_definer_reviews r
              WHERE r.signature IN ('create_company_with_owner(jsonb)', 'supplier_bank_verification_default_on(uuid,text)')
                AND r.body_md5 IS DISTINCT FROM public.app_definer_hash(
                      (CASE r.signature WHEN 'create_company_with_owner(jsonb)' THEN 'public.create_company_with_owner(jsonb)'
                       ELSE v_fn END)::regprocedure)) THEN
    RAISE EXCEPTION '1069: a registry row does not hold its function''s hash';
  END IF;
END $$;

-- 930's rules still hold for the objects 1069 touches.
DO $$
DECLARE v text;
BEGIN
  FOR v IN SELECT x FROM public.app_pool_reach_violations() AS x
    WHERE x ~ 'approval_enforcement|supplier_bank_verifications|create_company_with_owner|supplier_bank_verification_default_on'
    ORDER BY 1 LOOP
    RAISE EXCEPTION '1069: %', v;
  END LOOP;
END $$;
