-- 1065 (wave 7 AAb, W20 part 2 + W18 types): the AP/AR and approval actor ids, and every document-author array, to TEXT.
--
-- WHY: users.id is varchar and a user id need not be UUID-shaped (`sage-import-bot-…`). These columns were uuid and
-- uuid[], so such a user got 22P02 (a 500) the moment they created, approved, cancelled or edited one of these
-- documents, or raised or decided an approval. 999w (HYb) did the payroll, SARS and tax tables; this is the rest.
--
-- WHAT, one ALTER per table (each column USING col::text: a uuid's text is its canonical lower-case spelling):
--   the ten AAa tables' actor columns (vat_adjustments is already TEXT, 999w): supplier_invoices, supplier_payments,
--     customer_payments, credit_notes, recurring_invoices, customer_write_offs, accounting_adjustments,
--     supplier_payment_batches, recurring_journals;
--   approval_requests.requested_by, decided_by, past_requesters (uuid[] -> text[]) and content_authors;
--   every content_authors uuid[] (customer_invoices, customer_quotes, customer_sales_orders, gl_journal_entries,
--     recurring_transaction_templates, time_entries besides the tables above) and suppliers / gl_accounts
--     .bank_details_setters, each existing '{}' default re-typed (a type change would keep '{}'::uuid[]). An author array
--     cannot stay uuid[] once a creator column is TEXT: approval_add_author(content_authors, created_by) would drop or
--     refuse a non-UUID maker.
-- Functions: approval_add_author gains (text[], text) and (text[], uuid); the (uuid[], uuid) original stays for the old
-- colour. approval_document_authors, its _pre_payroll_951 branch and approval_supplier_payment_authors return text[]
-- (DROP + CREATE: a return type cannot be replaced). They are granted to app_user and revoked from PUBLIC: for
-- approval_supplier_payment_authors that is tighter than before (PUBLIC could execute it). raise / rebind / decide (SECURITY
-- DEFINER, 930 rows re-registered below) write the actor as text; decide compares the stored requester, past
-- requesters and authors lowered (AAa breaker input a: rows written before this are lower-case uuid text, and a mixed-
-- case id must not slip past authors.has). raise and rebind store the requester lowered (872's uuid cast did) and
-- refuse an id the company holds under two spellings (RA009, 1050's check, now in rebind too). approval_request_
-- assert_caller compares the session's subject as lowered text instead of casting it to uuid (a non-UUID subject was
-- refused RA009 / FORGED before any write); the insert guard requires requested_by = lower(subject) exactly. The twin
-- refusal counts memberships lowering to the id (two or more).
-- THE MEMBER ACTING is company_users.user_id = auth.uid(), exactly: caller_sees, assert_write_role,
-- approval_company_other_members (a definer, re-registered), approval_roster_snapshot and decide. So a sole member
-- stored with an upper-case letter acts, and a user whose id differs from a member's only in case is not that member.
-- Case is folded only to compare people (requester, past requesters, authors, setters). decide writes the member's
-- stored id to audit_log (which references users.id). 876's verification guard and 881's switch-on baseline match a setter
-- by lower(). approval_list_member_name (new) names the lower-case requester / decider of a mixed-case member.
-- company_users gains a unique index on (company_id, lower(user_id)) (the migration halts first if twins exist), and
-- approval_add_author(text[], text) appends an id lowered, so author and setter arrays hold one spelling per person.
--
-- WHO MAY APPROVE, one rule for every document type: approval_id_may_decide (new). A user whose id is not UUID-shaped
-- creates and edits, but decides no approval request, bank control or tax directive, is nobody's eligible approver and
-- never uses the sole-approver exception: an author column may hold another id in their place, here or in the previous
-- release, so segregation of duties cannot be judged for them. The rule governs approvals under a control that is
-- switched on. With a document type's control off, no segregation of duties is asked of anybody: whoever holds the
-- Approve permission approves such a document directly, their own included, and so does this user. A rejection or a
-- withdrawal releases nothing: the role checks alone govern it. Applied where every
-- path passes: approval_request_decide, supplier_bank_verification_guard, bank_rule_decision_guard and
-- bank_control_sole_at_floor (877). approval_company_other_members lists such a member with their own role: requests
-- store that roster, and one raised before 1065 must still match it. So whoever counts approvers asks the rule.
-- w7-aab-decider-rule-schema.int.test.ts turns red when a function that approves, or counts approvers, leaves it out;
-- the app's half is idMayDecide.
--
-- users.id IS LOWER CASE (CHECK users_id_lower_case, validated): two accounts whose ids differ only in case cannot
-- exist, so an id stored lowered (requester, author, setter) names one person, past members included. Every writer
-- passes a GoTrue id or gen_random_uuid(), both lower case.
--
-- CENSUS (dev, pasted in the PR body): no view, policy, constraint, index or trigger column list depends on any of
-- these columns (pg_depend: only the array defaults, re-typed here). Function bodies that
-- name them: the ones replaced here; ap_backfill_supplier_payment_documents (inserts a uuid into created_by: assigns
-- to TEXT) and intercompany_*_target_ok (compare ::text already) need no change.
--
-- OLD COLOUR = AAb part 1 (#1970, LIVE before this is queued): every actor write binds untyped, compares col::text, reads
-- the arrays ::text[] and stamps through approval_add_author(col, $1::UUID) (the (text[], uuid) overload) or a NULL-or-
-- column CASE; proved on this schema in tests/integration/w7-aab-previous-release.int.test.ts.
--
-- LOCKS: the data halts below read without a lock that a request waits for. Then every table locked here is locked before
-- anything is changed: ACCESS EXCLUSIVE on users (its CHECK) and on each table that is rewritten (a type change
-- rewrites), and, against writes only, company_users (its unique index) and tax_directives (its trigger).
-- All of them or none: a try waits for users alone, takes the rest only if each is free at that moment, and otherwise
-- lets go of everything, pauses 0.25 s holding none of them, so that waiting requests get through, and tries again. So
-- this file never waits for one of these tables while it holds another, and cannot deadlock over them with a request, in
-- whatever order that request takes them. HOW LONG REQUESTS CAN BE HELD UP, over all tries together:
--   at most 5 s for all tries' waits, the last one's included; the longest single wait is 1 s (requests queue behind it);
--   at most 15 s from the first lock of the try that succeeds, for this file and the runner's two pauses after it (below).
--   Tries that gave up do not count towards these 15 s;
--   the runner's own tracking row, normally a few milliseconds: at most 5 s for each lock it has to wait for, and never
--   more than was left of the 15 s;
--   the commit itself, one flush to disk: PostgreSQL limits neither that nor a flush under way when a limit is reached.
-- So 20 s, 25 s if another session locks the tracking table just then, and under 35 s whatever happens, plus such a flush.
-- No new try starts 60 s after the first. When the 5 s or the 60 s are used up the file stops with a message that says
-- so: nothing is changed, no lock is left, and it can be run again.
-- users is the one waited for although only its CHECK needs it: every request reads it first, so it is hardly ever free
-- without a wait. A shorter lock on users needs a file of its own.
-- Rewrite times on generated rows: PR body.
--
-- Rollback: code only (scripts/rollback-deploy.sh); the previous release (AAb part 1) runs on this schema. The columns
-- are not turned back: a non-UUID id written after this would not cast.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- BEGIN pre-lock halts (read by w7-aab-decider-rule-schema.int.test.ts)
-- Before any lock or rewrite, counts only, each with its fix, so that a release that would halt holds nobody up. Both
-- halts are asked again, by the same function, once every lock is held (below). A person settles these first:
--   1. An active member who can approve today and whose id is not UUID-shaped: under a control 1065 takes that away
--      (see WHO MAY APPROVE), and nobody's second pair of eyes is then left to them. "Can approve" is
--      what approval asks: an account in good standing (isActiveUserAccount), a company that is live, the role owner or
--      admin, or manager unless Approve is withheld and no module grants it back (permissionService.memberMay). A
--      platform admin approves nothing without such a membership.
--   2. A user id with a capital (users_id_lower_case, below).
-- What such a user approved before needs no halt. Supplier bank details they verified last, where the company has that
-- control on, count as unverified from 1065 on, in both releases: a payment to that supplier is refused until another
-- approver verifies them. A NOTICE gives their count. approval_requests.decided_by is uuid until 1065, so it holds none
-- of their decisions, and an approved bank rule or tax directive is not judged again.
-- Approving a tax directive asks a write role with Payroll read and write, not Approve (withPayrollDetailAccess), so a
-- manager whose Approve is withheld, and whom halt 1 therefore passes, may do it today where Payroll was granted to them.
-- From 1065 on they may not. No halt: another member approves the directive. A NOTICE gives the count.
CREATE OR REPLACE FUNCTION pg_temp.m1065_people_halts() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_uuid CONSTANT pg_catalog.text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_approvers pg_catalog.int8;
  v_capitals pg_catalog.int8;
BEGIN
  SELECT pg_catalog.count(*) INTO v_approvers
    FROM public.company_users cu
    JOIN public.users u ON u.id = cu.user_id
    JOIN public.companies c ON c.id = cu.company_id
   WHERE pg_catalog.lower(cu.user_id) !~ v_uuid
     AND u.is_active IS TRUE AND u.suspended_at IS NULL AND COALESCE(pg_catalog.lower(u.status), 'active') = 'active'
     AND c.status IS DISTINCT FROM 'suspended' AND c.status IS DISTINCT FROM 'deleted' AND c.suspended_at IS NULL
     AND (cu.role IN ('owner', 'admin') OR (cu.role = 'manager' AND (cu.approve_withheld IS NOT TRUE OR EXISTS (
           SELECT 1 FROM public.company_user_permissions p
            WHERE p.company_id = cu.company_id AND p.user_id = cu.user_id AND p.can_approve IS TRUE))));
  IF v_approvers > 0 THEN
    RAISE EXCEPTION '1065: % active membership(s) that can approve belong to users whose id is not UUID-shaped, and from 1065 on such a user approves nothing under an approval control. Fix: suspend those users, or make those memberships viewer (a company''s only owner can only be suspended, or replaced as owner first), then deploy again.',
      v_approvers USING ERRCODE = '23514';
  END IF;
  SELECT pg_catalog.count(*) INTO v_capitals FROM public.users u WHERE u.id <> pg_catalog.lower(u.id);
  IF v_capitals > 0 THEN
    RAISE EXCEPTION '1065: % user id(s) hold a capital letter, which users_id_lower_case refuses. Fix: delete the accounts no record names, rename the others to the lower-case id together with every record that names them, then deploy again.',
      v_capitals USING ERRCODE = '23514';
  END IF;
END $$;
SELECT pg_temp.m1065_people_halts();

-- The two NOTICEs. They stop nothing and are counted once, here, before the locks: a change made while the file waits
-- for its locks is not in them.
DO $$
DECLARE
  v_uuid CONSTANT pg_catalog.text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_verified pg_catalog.int8;
  v_directives pg_catalog.int8;
BEGIN
  SELECT pg_catalog.count(*) INTO v_verified
    FROM public.suppliers s
    JOIN LATERAL (SELECT v.verified_by FROM public.supplier_bank_verifications v
                   WHERE v.company_id = s.company_id AND v.supplier_id = s.id ORDER BY v.seq DESC LIMIT 1) latest ON true
   WHERE s.deleted_at IS NULL AND pg_catalog.lower(latest.verified_by) !~ v_uuid
     AND EXISTS (SELECT 1 FROM public.approval_enforcement e
                  WHERE e.company_id = s.company_id AND e.document_type = 'supplier_bank_details')
     AND public.supplier_bank_verified(s.company_id, s.id);
  IF v_verified > 0 THEN
    RAISE NOTICE '1065: % supplier(s) have bank details last verified by a user whose id is not UUID-shaped. They count as unverified from now on: payments to them are refused until another approver verifies the details.', v_verified;
  END IF;
  SELECT pg_catalog.count(*) INTO v_directives
    FROM public.company_users cu
    JOIN public.users u ON u.id = cu.user_id
    JOIN public.companies c ON c.id = cu.company_id
    JOIN public.company_user_permissions p ON p.company_id = cu.company_id AND p.user_id = cu.user_id
     AND p.module_key = 'payroll' AND p.can_read IS TRUE AND p.can_write IS TRUE
   WHERE pg_catalog.lower(cu.user_id) !~ v_uuid AND cu.role = 'manager' AND cu.approve_withheld IS TRUE
     AND u.is_active IS TRUE AND u.suspended_at IS NULL AND COALESCE(pg_catalog.lower(u.status), 'active') = 'active'
     AND c.status IS DISTINCT FROM 'suspended' AND c.status IS DISTINCT FROM 'deleted' AND c.suspended_at IS NULL;
  IF v_directives > 0 THEN
    RAISE NOTICE '1065: % active membership(s) without Approve, of users whose id is not UUID-shaped, may approve tax directives today through Payroll. From now on they may not: another owner, admin or manager approves them.', v_directives;
  END IF;
END $$;
-- END pre-lock halts

-- ONE LIMIT for everything from the first lock of the successful try on: 15 s. lock_timeout counts per table and
-- statement_timeout per statement, and transaction_timeout needs PostgreSQL 17, so a call directly before EVERY statement
-- after the locks leaves it only the time that is left (two that share one call could each wait that long). Past the
-- limit the running statement is cancelled (57014, PostgreSQL's own words) and the whole file rolls back: nothing
-- changed, nothing locked. The runner says so in the release log, and that after such a failure it can be run again
-- through the release runner (applyOne), which skips a file already applied. By hand after a success it would stop at
-- users_id_lower_case, which then exists.
-- A runner that stops answering is no running statement: after this file it is waited for twice (before its tracking row
-- and before its COMMIT), so each wait gets half of what is left, and past it PostgreSQL ends the session and rolls back.
-- Only the time without a statement counts there, not a slow drive. Both settings are LOCAL: they end with this transaction.
-- The tracking row between the two waits is a statement with a limit of its own, all that is left: it is not in the 15 s
-- (see LOCKS above for the true total).
CREATE OR REPLACE FUNCTION pg_temp.m1065_time_left() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_ms pg_catalog.int8 := 15000 - 1000 * (pg_catalog.date_part('epoch', pg_catalog.clock_timestamp())
    - pg_catalog.current_setting('isaflow.m1065_start')::pg_catalog.float8);
BEGIN
  IF v_ms < 1 THEN
    RAISE EXCEPTION '1065: over its limit of 15 seconds, counted from its first lock.' USING ERRCODE = '57014';
  END IF;
  PERFORM pg_catalog.set_config('statement_timeout', v_ms::pg_catalog.text, true);
  PERFORM pg_catalog.set_config('idle_in_transaction_session_timeout', ((v_ms + 1) / 2)::pg_catalog.text, true);
END $$;

-- BEGIN lock tries (read by w7-aab-lock-tries.int.test.ts)
-- See LOCKS above. The block keeps its own limits; this one only backs them up.
SET LOCAL statement_timeout = '70s';
DO $$
DECLARE
  v_began CONSTANT pg_catalog.timestamptz := pg_catalog.clock_timestamp();
  v_try_began pg_catalog.timestamptz;
  v_try pg_catalog.int4 := 0;
  v_held pg_catalog.int8 := 0; -- ms that the tries so far could hold requests up
  v_wait pg_catalog.int8;
  v_reason pg_catalog.text;
BEGIN
  LOOP
    v_wait := LEAST(1000, 5000 - v_held);
    IF v_wait < 1 OR pg_catalog.clock_timestamp() - v_began > interval '60 seconds' THEN
      RAISE EXCEPTION '1065: gave up after % tries: other sessions kept its tables in use (last: %). Requests were held up for % ms in all. Nothing was changed and no lock is left: run the release again when it is quieter.',
        v_try, v_reason, v_held USING ERRCODE = '55P03';
    END IF;
    v_try := v_try + 1;
    v_try_began := pg_catalog.clock_timestamp();
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', v_wait::pg_catalog.text, true);
      LOCK TABLE public.users IN ACCESS EXCLUSIVE MODE;
      PERFORM pg_catalog.set_config('isaflow.m1065_start', pg_catalog.date_part('epoch', pg_catalog.clock_timestamp())::pg_catalog.text, true);
      LOCK TABLE public.accounting_adjustments, public.approval_requests, public.credit_notes, public.customer_invoices,
        public.customer_payments, public.customer_quotes, public.customer_sales_orders, public.customer_write_offs,
        public.gl_accounts, public.gl_journal_entries, public.recurring_invoices, public.recurring_journals,
        public.recurring_transaction_templates, public.supplier_invoices, public.supplier_payment_batches,
        public.supplier_payments, public.suppliers, public.time_entries
        IN ACCESS EXCLUSIVE MODE NOWAIT;
      LOCK TABLE public.company_users IN SHARE MODE NOWAIT;
      LOCK TABLE public.tax_directives IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
      EXIT;
    EXCEPTION WHEN lock_not_available THEN -- leaving this block lets go of what the try had locked
      GET STACKED DIAGNOSTICS v_reason = MESSAGE_TEXT;
    END;
    v_held := v_held + pg_catalog.ceil(1000 * pg_catalog.date_part('epoch', pg_catalog.clock_timestamp() - v_try_began))::pg_catalog.int8;
    PERFORM pg_catalog.pg_sleep(0.25);
  END LOOP;
  RAISE NOTICE '1065: tables locked at try %, after holding requests up for % ms in the tries before it.', v_try, v_held;
END $$;
-- END lock tries

-- BEGIN halts under the locks
-- Between the first count and the lock somebody may have been made an approver, or an account with a capital created. The
-- same two halts again, now that nobody can write users or company_users. companies and company_user_permissions, which
-- they read too, are not locked: a company or a permission restored just then could as well be restored after the release,
-- and such a user approves nothing from here on.
SELECT pg_temp.m1065_time_left();
SELECT pg_temp.m1065_people_halts();
-- END halts under the locks

-- Validated at once (no NOT VALID: an existing row with a capital would then refuse every later update of itself).
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.users ADD CONSTRAINT users_id_lower_case CHECK (id::text = pg_catalog.lower(id::text));

-- The one rule on who may approve (see the header): a UUID-shaped id, in any case. No data, so PUBLIC may call it, as
-- 877's rank ladder: the guard triggers below run as whichever role writes.
SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.approval_id_may_decide(p_user_id pg_catalog.text)
 RETURNS pg_catalog.bool
 LANGUAGE sql
 IMMUTABLE PARALLEL SAFE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT COALESCE(pg_catalog.lower(p_user_id) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
$$;
SELECT pg_temp.m1065_time_left();
GRANT EXECUTE ON FUNCTION public.approval_id_may_decide(pg_catalog.text) TO app_user;

SELECT pg_temp.m1065_time_left();
-- BEGIN case-twin index (read by w7-aab-case-twin-index.int.test.ts)
-- One membership per person and company, whatever the case of the id: every approval lookup (role, roster, other
-- members, the twin refusal) matches company_users by lower(user_id), so two rows differing only in case would be
-- ambiguous. The SHARE lock taken above makes the check and the build see the same rows; a twin halts the migration (and the
-- deploy) with the rows named, before the index is attempted. Not CONCURRENTLY: a migration runs in one transaction,
-- and the build holds only a SHARE lock (reads go on; membership writes wait) on a table of a few rows per company.
DO $$
DECLARE
  v_twins pg_catalog.text;
BEGIN
  SELECT pg_catalog.string_agg(pg_catalog.format('company %s: %s', t.company_id, t.ids), '; ' ORDER BY t.company_id::pg_catalog.text, t.ids)
    INTO v_twins
    FROM (SELECT cu.company_id, pg_catalog.string_agg(cu.user_id, ', ' ORDER BY cu.user_id) AS ids
            FROM public.company_users cu
           GROUP BY cu.company_id, pg_catalog.lower(cu.user_id)
          HAVING pg_catalog.count(*) > 1) t;
  IF v_twins IS NOT NULL THEN
    RAISE EXCEPTION '1065: company_users holds memberships whose user ids differ only in case. Fix: remove one membership of each pair, then deploy again: %', v_twins
      USING ERRCODE = '23505';
  END IF;
END $$;
SELECT pg_temp.m1065_time_left();
CREATE UNIQUE INDEX IF NOT EXISTS company_users_company_id_lower_user_id_key
  ON public.company_users (company_id, pg_catalog.lower(user_id));
-- END case-twin index

SELECT pg_temp.m1065_time_left();
ALTER TABLE public.supplier_invoices
  ALTER COLUMN created_by TYPE TEXT USING created_by::text,
  ALTER COLUMN approved_by TYPE TEXT USING approved_by::text,
  ALTER COLUMN content_authors DROP DEFAULT,
  ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],
  ALTER COLUMN content_authors SET DEFAULT '{}'::text[];
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.supplier_payments
  ALTER COLUMN created_by TYPE TEXT USING created_by::text,
  ALTER COLUMN approved_by TYPE TEXT USING approved_by::text,
  ALTER COLUMN content_authors DROP DEFAULT,
  ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],
  ALTER COLUMN content_authors SET DEFAULT '{}'::text[];
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.customer_payments
  ALTER COLUMN created_by TYPE TEXT USING created_by::text,
  ALTER COLUMN confirmed_by TYPE TEXT USING confirmed_by::text;
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.credit_notes
  ALTER COLUMN created_by TYPE TEXT USING created_by::text,
  ALTER COLUMN approved_by TYPE TEXT USING approved_by::text,
  ALTER COLUMN cancelled_by TYPE TEXT USING cancelled_by::text,
  ALTER COLUMN content_authors DROP DEFAULT,
  ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],
  ALTER COLUMN content_authors SET DEFAULT '{}'::text[];
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.recurring_invoices
  ALTER COLUMN created_by TYPE TEXT USING created_by::text,
  ALTER COLUMN content_authors DROP DEFAULT,
  ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],
  ALTER COLUMN content_authors SET DEFAULT '{}'::text[];
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.customer_write_offs
  ALTER COLUMN created_by TYPE TEXT USING created_by::text,
  ALTER COLUMN approved_by TYPE TEXT USING approved_by::text;
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.accounting_adjustments
  ALTER COLUMN created_by TYPE TEXT USING created_by::text,
  ALTER COLUMN approved_by TYPE TEXT USING approved_by::text;
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.supplier_payment_batches
  ALTER COLUMN created_by TYPE TEXT USING created_by::text,
  ALTER COLUMN processed_by TYPE TEXT USING processed_by::text,
  ALTER COLUMN content_authors DROP DEFAULT,
  ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],
  ALTER COLUMN content_authors SET DEFAULT '{}'::text[];
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.recurring_journals
  ALTER COLUMN created_by TYPE TEXT USING created_by::text,
  ALTER COLUMN content_authors DROP DEFAULT,
  ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],
  ALTER COLUMN content_authors SET DEFAULT '{}'::text[];
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.approval_requests
  ALTER COLUMN requested_by TYPE TEXT USING requested_by::text,
  ALTER COLUMN decided_by TYPE TEXT USING decided_by::text,
  ALTER COLUMN past_requesters DROP DEFAULT,
  ALTER COLUMN past_requesters TYPE TEXT[] USING past_requesters::text[],
  ALTER COLUMN past_requesters SET DEFAULT '{}'::text[],
  ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[];
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.customer_invoices
  ALTER COLUMN content_authors DROP DEFAULT,
  ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],
  ALTER COLUMN content_authors SET DEFAULT '{}'::text[];
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.customer_quotes
  ALTER COLUMN content_authors DROP DEFAULT,
  ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],
  ALTER COLUMN content_authors SET DEFAULT '{}'::text[];
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.customer_sales_orders
  ALTER COLUMN content_authors DROP DEFAULT,
  ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],
  ALTER COLUMN content_authors SET DEFAULT '{}'::text[];
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.gl_journal_entries
  ALTER COLUMN content_authors DROP DEFAULT,
  ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],
  ALTER COLUMN content_authors SET DEFAULT '{}'::text[];
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.recurring_transaction_templates
  ALTER COLUMN content_authors DROP DEFAULT,
  ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],
  ALTER COLUMN content_authors SET DEFAULT '{}'::text[];
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.time_entries
  ALTER COLUMN content_authors DROP DEFAULT,
  ALTER COLUMN content_authors TYPE TEXT[] USING content_authors::text[],
  ALTER COLUMN content_authors SET DEFAULT '{}'::text[];
SELECT pg_temp.m1065_time_left();
ALTER TABLE public.suppliers
  ALTER COLUMN bank_details_setters DROP DEFAULT,
  ALTER COLUMN bank_details_setters TYPE TEXT[] USING bank_details_setters::text[],
  ALTER COLUMN bank_details_setters SET DEFAULT '{}'::text[];
SELECT pg_temp.m1065_time_left();
-- gl_accounts.bank_details_setters has no default (922b: nullable, NULL until a paying-account edit), so none is added.
ALTER TABLE public.gl_accounts
  ALTER COLUMN bank_details_setters TYPE TEXT[] USING bank_details_setters::text[];
SELECT pg_temp.m1065_time_left();

-- The author set on text, canonical: an id is appended lowered (a uuid's canonical spelling, what the uuid[] cast
-- stored) and found in any case, so every writer through it stores one spelling per person (breaker R1). The
-- (uuid[], uuid) original (712) stays: the old colour's practice copy still passes a uuid[].
CREATE OR REPLACE FUNCTION public.approval_add_author(p_authors pg_catalog.text[], p_user pg_catalog.text)
 RETURNS pg_catalog.text[]
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  -- NULL elements are dropped: the author unions below test `<> ALL (base)`, which one NULL element turns UNKNOWN for
  -- every other author, silently leaving them out.
  SELECT CASE WHEN p_user IS NULL
                OR EXISTS (SELECT 1 FROM pg_catalog.unnest(p_authors) x WHERE pg_catalog.lower(x) = pg_catalog.lower(p_user))
              THEN pg_catalog.array_remove(COALESCE(p_authors, '{}'), NULL)
              ELSE pg_catalog.array_append(pg_catalog.array_remove(COALESCE(p_authors, '{}'), NULL), pg_catalog.lower(p_user)) END
$$;
-- The old colour's approval_add_author(col, $1::UUID) on a text[] column.
SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.approval_add_author(p_authors pg_catalog.text[], p_user pg_catalog.uuid)
 RETURNS pg_catalog.text[]
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT public.approval_add_author(p_authors, p_user::pg_catalog.text)
$$;
-- app_user calls both (every author write); granted by name, so it does not rest on PUBLIC's default EXECUTE alone.
SELECT pg_temp.m1065_time_left();
GRANT EXECUTE ON FUNCTION public.approval_add_author(pg_catalog.text[], pg_catalog.text) TO app_user;
SELECT pg_temp.m1065_time_left();
GRANT EXECUTE ON FUNCTION public.approval_add_author(pg_catalog.text[], pg_catalog.uuid) TO app_user;

-- Return types change: dropped and re-created (bodies 923 / 951 / 999w, on text); grants below (see the header).
-- The three call one another in a cycle (supplier payment -> document authors -> pre-951 -> supplier payment), so their
-- bodies are checked at first call, not at CREATE; the integration suite calls every branch.
SET LOCAL check_function_bodies = off;
SELECT pg_temp.m1065_time_left();
DROP FUNCTION public.approval_document_authors(pg_catalog.uuid, pg_catalog.text, pg_catalog.uuid);
SELECT pg_temp.m1065_time_left();
DROP FUNCTION public.approval_document_authors_pre_payroll_951(pg_catalog.uuid, pg_catalog.text, pg_catalog.uuid);
SELECT pg_temp.m1065_time_left();
DROP FUNCTION public.approval_supplier_payment_authors(pg_catalog.uuid, pg_catalog.uuid);

SELECT pg_temp.m1065_time_left();
CREATE FUNCTION public.approval_supplier_payment_authors(p_company_id uuid, p_payment_id uuid)
 RETURNS text[]
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT b.base || ARRAY(
    SELECT DISTINCT d.author FROM public.payment_allocations pa
    CROSS JOIN LATERAL unnest(public.approval_document_authors(sp.company_id, 'supplier_invoice', pa.invoice_id)) d(author)
    WHERE pa.payment_id = sp.id AND d.author IS NOT NULL AND d.author <> ALL (b.base)
    ORDER BY d.author)
  FROM public.supplier_payments sp
  LEFT JOIN public.suppliers s ON s.id = sp.supplier_id AND s.company_id = sp.company_id
  LEFT JOIN public.gl_accounts ga ON ga.company_id = sp.company_id
    AND ga.id = COALESCE(sp.bank_account_id, (SELECT pb.bank_account_id FROM public.supplier_payment_batches pb
                                              WHERE pb.id = sp.batch_id AND pb.company_id = sp.company_id))
  CROSS JOIN LATERAL (SELECT public.approval_add_author(sp.content_authors, sp.created_by) AS own) o
  CROSS JOIN LATERAL (SELECT o.own || ARRAY(
    SELECT DISTINCT x.author FROM unnest(COALESCE(s.bank_details_setters, '{}') || COALESCE(ga.bank_details_setters, '{}')) x(author)
    WHERE x.author IS NOT NULL AND x.author <> ALL (o.own) ORDER BY x.author) AS base) b
  WHERE sp.id = p_payment_id AND sp.company_id = p_company_id
$$;

SELECT pg_temp.m1065_time_left();
CREATE FUNCTION public.approval_document_authors_pre_payroll_951(p_company_id uuid, p_document_type text, p_document_id uuid)
 RETURNS text[]
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT CASE p_document_type
    WHEN 'supplier_invoice' THEN (
      SELECT public.approval_add_author(si.content_authors, si.created_by)
      FROM public.supplier_invoices si
      WHERE si.id = p_document_id AND si.company_id = p_company_id AND si.deleted_at IS NULL
    )
    WHEN 'customer_credit_note' THEN (
      SELECT public.approval_add_author(cn.content_authors, cn.created_by)
      FROM public.credit_notes cn
      WHERE cn.id = p_document_id AND cn.company_id = p_company_id AND cn.type = 'customer'
    )
    WHEN 'supplier_credit_note' THEN (
      SELECT public.approval_add_author(cn.content_authors, cn.created_by)
      FROM public.credit_notes cn
      WHERE cn.id = p_document_id AND cn.company_id = p_company_id AND cn.type = 'supplier'
    )
    WHEN 'customer_invoice' THEN (
      SELECT b.base || ARRAY(
        SELECT d.author FROM (
          SELECT qa.author FROM public.customer_quotes q
          CROSS JOIN LATERAL unnest(q.content_authors || ARRAY[q.created_by::pg_catalog.text]) qa(author)
          WHERE q.converted_invoice_id = ci.id AND q.company_id = ci.company_id
          UNION
          SELECT sa.author FROM public.customer_sales_orders so
          CROSS JOIN LATERAL unnest(so.content_authors || ARRAY[so.created_by::pg_catalog.text]) sa(author)
          WHERE so.invoice_id = ci.id AND so.company_id = ci.company_id
          UNION
          SELECT qa.author FROM public.customer_sales_orders so
          JOIN public.customer_quotes q ON (q.id = so.quote_id OR q.converted_order_id = so.id)
            AND q.company_id = ci.company_id
          CROSS JOIN LATERAL unnest(q.content_authors || ARRAY[q.created_by::pg_catalog.text]) qa(author)
          WHERE so.invoice_id = ci.id AND so.company_id = ci.company_id
          UNION
          SELECT ta.author FROM public.time_entries te
          CROSS JOIN LATERAL unnest(te.content_authors) ta(author)
          WHERE te.invoice_id = ci.id AND te.company_id = ci.company_id
        ) d(author)
        WHERE d.author IS NOT NULL AND d.author <> ALL (b.base)
        ORDER BY d.author)
      FROM public.customer_invoices ci
      CROSS JOIN LATERAL (
        SELECT public.approval_add_author(ci.content_authors, ci.created_by::pg_catalog.text) AS base
      ) b
      WHERE ci.id = p_document_id AND ci.company_id = p_company_id AND ci.deleted_at IS NULL
    )
    WHEN 'supplier_payment' THEN (
      SELECT public.approval_supplier_payment_authors(sp.company_id, sp.id)
      FROM public.supplier_payments sp
      WHERE sp.id = p_document_id AND sp.company_id = p_company_id AND sp.batch_id IS NULL
    )
    WHEN 'payment_batch' THEN (
      SELECT b2.base || ARRAY(
        SELECT DISTINCT m.author FROM public.supplier_payments sp
        CROSS JOIN LATERAL unnest(public.approval_supplier_payment_authors(sp.company_id, sp.id)) m(author)
        WHERE sp.batch_id = b.id AND sp.company_id = b.company_id
          AND m.author IS NOT NULL AND m.author <> ALL (b2.base)
        ORDER BY m.author)
      FROM public.supplier_payment_batches b
      CROSS JOIN LATERAL (SELECT public.approval_add_author(b.content_authors, b.created_by) AS base) b2
      WHERE b.id = p_document_id AND b.company_id = p_company_id
    )
    WHEN 'manual_journal' THEN (
      SELECT public.approval_add_author(je.content_authors, je.created_by::pg_catalog.text)
      FROM public.gl_journal_entries je
      WHERE je.id = p_document_id AND je.company_id = p_company_id
    )
  END
$$;

SELECT pg_temp.m1065_time_left();
CREATE FUNCTION public.approval_document_authors(p_company_id uuid, p_document_type text, p_document_id uuid)
 RETURNS text[]
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT CASE WHEN p_document_type = 'pay_run' THEN COALESCE((
    SELECT ARRAY[h.prepared_by] FROM public.payroll_run_headers h
    WHERE h.id = p_document_id AND h.company_id = p_company_id AND h.prepared_by IS NOT NULL
  ), '{}'::pg_catalog.text[])
  ELSE public.approval_document_authors_pre_payroll_951(p_company_id, p_document_type, p_document_id) END
$$;

SET LOCAL check_function_bodies = on;

SELECT pg_temp.m1065_time_left();
REVOKE ALL ON FUNCTION public.approval_supplier_payment_authors(pg_catalog.uuid, pg_catalog.uuid) FROM PUBLIC;
SELECT pg_temp.m1065_time_left();
REVOKE ALL ON FUNCTION public.approval_document_authors_pre_payroll_951(pg_catalog.uuid, pg_catalog.text, pg_catalog.uuid) FROM PUBLIC;
SELECT pg_temp.m1065_time_left();
REVOKE ALL ON FUNCTION public.approval_document_authors(pg_catalog.uuid, pg_catalog.text, pg_catalog.uuid) FROM PUBLIC;
SELECT pg_temp.m1065_time_left();
GRANT EXECUTE ON FUNCTION public.approval_supplier_payment_authors(pg_catalog.uuid, pg_catalog.uuid) TO app_user;
SELECT pg_temp.m1065_time_left();
GRANT EXECUTE ON FUNCTION public.approval_document_authors_pre_payroll_951(pg_catalog.uuid, pg_catalog.text, pg_catalog.uuid) TO app_user;
SELECT pg_temp.m1065_time_left();
GRANT EXECUTE ON FUNCTION public.approval_document_authors(pg_catalog.uuid, pg_catalog.text, pg_catalog.uuid) TO app_user;

-- The session's subject as lowered text (872 cast it to uuid, so a non-UUID subject was refused). Not a definer.
SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.approval_request_assert_caller(p_company_id pg_catalog.uuid, p_actor pg_catalog.text, p_allow_bypass pg_catalog.bool)
 RETURNS void
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  IF p_allow_bypass AND public.approval_request_caller_bypasses() THEN
    RETURN;
  END IF;
  IF p_actor IS NULL OR auth.uid() IS NULL OR pg_catalog.lower(auth.uid()) IS DISTINCT FROM pg_catalog.lower(p_actor) THEN
    RAISE EXCEPTION 'R035_APPROVAL_REQUEST_FORGED: an approval request may only be written by the session''s own user'
      USING ERRCODE = 'RA009';
  END IF;
  IF app.current_company_id() IS DISTINCT FROM p_company_id THEN
    RAISE EXCEPTION 'R035_APPROVAL_REQUEST_FORGED: an approval request may only be written for the request''s own company'
      USING ERRCODE = 'RA009';
  END IF;
END
$$;

-- 869's guard: requested_by (TEXT now) must be the session's subject lowered, exactly, so a stored requester is always
-- canonical (raise and rebind write it lowered). Not a definer.
SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.approval_request_insert_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  IF NOT (NEW.document_type = ANY (ARRAY['customer_credit_note', 'supplier_credit_note', 'customer_invoice',
                                         'supplier_payment', 'payment_batch', 'manual_journal']::pg_catalog.text[]))
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_roles r
       WHERE r.rolname = current_user AND (r.rolbypassrls OR r.rolsuper)) THEN
    RETURN NEW;
  END IF;
  -- No subject compares equal to nothing: a refusal, never a cast error.
  IF COALESCE(NEW.status, '') <> 'pending'
     OR auth.uid() IS NULL
     OR NEW.requested_by IS DISTINCT FROM pg_catalog.lower(auth.uid())
     OR NEW.decided_by IS NOT NULL
     OR NEW.decided_at IS NOT NULL
     OR pg_catalog.cardinality(COALESCE(NEW.past_requesters, '{}')) > 0 THEN
    RAISE EXCEPTION 'R035_APPROVAL_REQUEST_FORGED: a % approval request may only be inserted pending, undecided and raised by the session''s own user', NEW.document_type
      USING HINT = 'Raise the request through IsaFlow, then have an eligible approver decide it.';
  END IF;
  RETURN NEW;
END
$$;

-- The member acting is the row holding the session's own id, exactly (company_users' key, so at most one). Folding case
-- here would hand a member's role to another user whose id differs only in case. Neither is a definer.
SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.approval_request_caller_sees(p_company_id pg_catalog.uuid)
 RETURNS pg_catalog.bool
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT public.approval_request_caller_bypasses() OR EXISTS (
    SELECT 1 FROM public.company_users cu
    WHERE cu.company_id = p_company_id AND cu.user_id = auth.uid())
$$;

SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.approval_request_assert_write_role(p_company_id pg_catalog.uuid, p_actor pg_catalog.text, p_allow_bypass pg_catalog.bool)
 RETURNS void
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_role pg_catalog.text;
BEGIN
  IF p_allow_bypass AND public.approval_request_caller_bypasses() THEN
    RETURN;
  END IF;
  SELECT cu.role::pg_catalog.text INTO v_role FROM public.company_users cu
  WHERE cu.company_id = p_company_id AND cu.user_id = auth.uid() AND pg_catalog.lower(cu.user_id) = pg_catalog.lower(p_actor);
  IF NOT public.approval_request_may_write(v_role) THEN
    RAISE EXCEPTION 'Your role (%) does not allow this action.', COALESCE(v_role, 'none') USING ERRCODE = 'RA008';
  END IF;
END
$$;

SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.approval_company_other_members(p_company_id pg_catalog.uuid, p_user_id pg_catalog.text)
 RETURNS TABLE(user_id text, role text, is_active boolean, status text, suspended_at timestamp with time zone)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
BEGIN
  IF auth.uid() IS NULL OR pg_catalog.lower(auth.uid()) IS DISTINCT FROM pg_catalog.lower(p_user_id) THEN
    RAISE EXCEPTION 'approval_company_other_members: may only be asked on behalf of the caller'
      USING ERRCODE = '42501';
  END IF;
  IF app.current_company_id() IS NULL OR app.current_company_id() IS DISTINCT FROM p_company_id THEN
    RAISE EXCEPTION 'approval_company_other_members: answers only for the request''s own company'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.company_users cu JOIN public.users u ON u.id = cu.user_id
    WHERE cu.company_id = p_company_id AND cu.user_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'approval_company_other_members: cannot see the caller''s own membership in this company'
      USING ERRCODE = '42501';
  END IF;
  -- Everyone with their own role, a member who may approve nothing included: this is the roster a request stores, and a
  -- change of it must show. A reader that counts approvers asks approval_id_may_decide.
  RETURN QUERY
    SELECT cu.user_id::pg_catalog.text, cu.role::pg_catalog.text, u.is_active, u.status::pg_catalog.text, u.suspended_at
    FROM public.company_users cu
    LEFT JOIN public.users u ON u.id = cu.user_id
    WHERE cu.company_id = p_company_id AND cu.user_id <> auth.uid();
END
$$;

SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.approval_roster_snapshot(p_company_id pg_catalog.uuid, p_user_id pg_catalog.text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT jsonb_build_object(
    'requester_role', (SELECT cu.role FROM public.company_users cu
                       WHERE cu.company_id = p_company_id AND cu.user_id = auth.uid()
                         AND pg_catalog.lower(cu.user_id) = pg_catalog.lower(p_user_id)),
    'others', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'user_id', m.user_id, 'role', m.role, 'is_active', m.is_active,
               'status', m.status, 'suspended', m.suspended_at IS NOT NULL) ORDER BY m.user_id)
      FROM public.approval_company_other_members(p_company_id, p_user_id) m
    ), '[]'::jsonb))
$$;

-- 876's verification guard and 881's switch-on baseline: a setter is matched by lower() on both sides (ids are stored as
-- written; a pre-1065 setter was lowered by the uuid cast while the verifier's id keeps its case). Neither is a definer.
SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.supplier_bank_verification_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  s RECORD;
  roster pg_catalog.jsonb;
BEGIN
  NEW.verified_at := pg_catalog.now();
  NEW.seq := pg_catalog.nextval(pg_catalog.pg_get_serial_sequence('public.supplier_bank_verifications', 'seq'));
  -- Whoever verifies (or switches on) holds at least the verifier floor,
  -- admin. The rank ladder lives in TypeScript (APPROVER_RANK); these are
  -- its roles ranking at or above admin, pinned against it by
  -- supplierBankVerificationCensus. A rule can raise the bar above the floor
  -- only in TypeScript, which judges it.
  -- 1065: and an id that may decide (approval_id_may_decide).
  IF NOT public.approval_id_may_decide(NEW.verified_by) OR NOT EXISTS (
    SELECT 1 FROM public.company_users cu JOIN public.users u ON u.id = cu.user_id
    WHERE cu.company_id = NEW.company_id AND cu.user_id = NEW.verified_by
      AND cu.role IN ('super_admin', 'owner', 'system', 'admin')
      AND u.is_active IS TRUE AND u.suspended_at IS NULL AND COALESCE(pg_catalog.lower(u.status), 'active') = 'active'
  ) THEN
    RAISE EXCEPTION 'supplier_bank_verifications: % does not hold the admin role or above, in good standing, in this company', NEW.verified_by
      USING ERRCODE = '23514';
  END IF;
  SELECT public.supplier_bank_fingerprint(x.bank_name, x.bank_account_number, x.bank_branch_code,
                                          x.bank_account_type, x.bank_account_holder) AS fingerprint,
         COALESCE(x.bank_details_setters::pg_catalog.text[], '{}') AS setters
    INTO s
    FROM public.suppliers x
   WHERE x.id = NEW.supplier_id AND x.company_id = NEW.company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'supplier_bank_verifications: supplier % not found in company %', NEW.supplier_id, NEW.company_id
      USING ERRCODE = '23503';
  END IF;
  IF NEW.fingerprint IS DISTINCT FROM s.fingerprint THEN
    RAISE EXCEPTION 'supplier_bank_verifications: the fingerprint is not the supplier''s current bank details'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.kind = 'baseline' THEN
    -- Only the switch-on writes a baseline: the enforcement row its own
    -- transaction inserted, by the same person.
    IF NOT EXISTS (
      SELECT 1 FROM public.approval_enforcement ae
      WHERE ae.company_id = NEW.company_id AND ae.document_type = 'supplier_bank_details'
        AND ae.enabled_by = NEW.verified_by AND ae.enabled_at = pg_catalog.now()
    ) THEN
      RAISE EXCEPTION 'supplier_bank_verifications: a baseline is written only by switching the control on'
        USING ERRCODE = '23514';
    END IF;
    -- Only the company's FIRST switch-on baselines: once it has any row from
    -- an earlier transaction, switching off and on again accepts nothing —
    -- not a pending change, nor a supplier created or given details since.
    IF EXISTS (
      SELECT 1 FROM public.supplier_bank_verifications v
      WHERE v.company_id = NEW.company_id AND NOT (v.kind = 'baseline' AND v.verified_at = pg_catalog.now())
    ) THEN
      RAISE EXCEPTION 'supplier_bank_verifications: verification was switched on before in this company; no new baseline'
        USING ERRCODE = '23514';
    END IF;
    -- …and never twice for one supplier.
    IF EXISTS (
      SELECT 1 FROM public.supplier_bank_verifications v
      WHERE v.company_id = NEW.company_id AND v.supplier_id = NEW.supplier_id
    ) THEN
      RAISE EXCEPTION 'supplier_bank_verifications: supplier % already has verification history; it is not baselined again',
        NEW.supplier_id USING ERRCODE = '23514';
    END IF;
    -- Not details the switcher set: switching off, changing and switching on
    -- again must not verify the switcher's own change.
    IF EXISTS (SELECT 1 FROM pg_catalog.unnest(s.setters) x WHERE pg_catalog.lower(x) = pg_catalog.lower(NEW.verified_by)) THEN
      RAISE EXCEPTION 'supplier_bank_verifications: % set these bank details and cannot baseline them', NEW.verified_by
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.approval_enforcement ae
    WHERE ae.company_id = NEW.company_id AND ae.document_type = 'supplier_bank_details'
  ) THEN
    RAISE EXCEPTION 'supplier_bank_verifications: supplier bank verification is not enforced for this company'
      USING ERRCODE = '23514';
  END IF;
  -- A setter of the current details verifies only as the sole approver,
  -- recorded as such (the roster CHECK demands its snapshot).
  IF NEW.kind = 'verified'
     AND EXISTS (SELECT 1 FROM pg_catalog.unnest(s.setters) x WHERE pg_catalog.lower(x) = pg_catalog.lower(NEW.verified_by)) THEN
    RAISE EXCEPTION 'supplier_bank_verifications: % set these bank details and cannot verify them', NEW.verified_by
      USING ERRCODE = '23514';
  END IF;
  IF NEW.kind = 'self_verified' THEN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(s.setters) x WHERE pg_catalog.lower(x) = pg_catalog.lower(NEW.verified_by)) THEN
      RAISE EXCEPTION 'supplier_bank_verifications: self_verified is only for a setter of the details'
        USING ERRCODE = '23514';
    END IF;
    -- The roster recorded is the roster now (708's snapshot, which answers only
    -- for the request's own user and company), and in it no OTHER active
    -- member reaches the admin floor: the sole-approver exception, R-035 Q2.
    roster := public.approval_roster_snapshot(NEW.company_id, NEW.verified_by);
    IF NEW.roster_snapshot IS DISTINCT FROM roster THEN
      RAISE EXCEPTION 'supplier_bank_verifications: roster_snapshot is not the company roster now'
        USING ERRCODE = '23514';
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_array_elements(roster -> 'others') e
      WHERE public.approval_id_may_decide(e ->> 'user_id') AND e ->> 'role' IN ('super_admin', 'owner', 'system', 'admin')
        AND (e ->> 'is_active') = 'true'
        AND COALESCE(e ->> 'suspended', 'false') = 'false'
        AND COALESCE(pg_catalog.lower(e ->> 'status'), 'active') = 'active'
    ) THEN
      RAISE EXCEPTION 'supplier_bank_verifications: another active member could verify, so self_verified is refused'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.approval_enforcement_bank_baseline(p_company_id uuid, p_actor text)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_count pg_catalog.int4;
BEGIN
  IF EXISTS (SELECT 1 FROM public.supplier_bank_verifications v WHERE v.company_id = p_company_id)
     OR EXISTS (SELECT 1 FROM public.audit_log a WHERE a.company_id = p_company_id AND a.entity_type = 'approval_enforcement'
                  AND a.entity_ref = 'supplier_bank_details' AND a.action = 'create') THEN
    RETURN 0;
  END IF;
  PERFORM 1 FROM public.suppliers s WHERE s.company_id = p_company_id ORDER BY s.id FOR SHARE;
  WITH inserted AS (
    INSERT INTO public.supplier_bank_verifications (company_id, supplier_id, fingerprint, kind, verified_by)
    SELECT s.company_id, s.id,
           public.supplier_bank_fingerprint(s.bank_name, s.bank_account_number, s.bank_branch_code, s.bank_account_type, s.bank_account_holder),
           'baseline', p_actor
    FROM public.suppliers s
    WHERE s.company_id = p_company_id AND s.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(s.bank_details_setters::pg_catalog.text[]) x
                      WHERE pg_catalog.lower(x) = pg_catalog.lower(p_actor))
      AND public.supplier_bank_details_present(s.bank_name, s.bank_account_number, s.bank_branch_code, s.bank_account_type, s.bank_account_holder)
      AND NOT EXISTS (SELECT 1 FROM public.supplier_bank_verifications v WHERE v.company_id = s.company_id AND v.supplier_id = s.id)
    RETURNING 1)
  SELECT pg_catalog.count(*)::pg_catalog.int4 INTO v_count FROM inserted;
  RETURN v_count;
END
$$;

-- 877's sole-approver test on a roster snapshot, with the rule added.
SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.bank_control_sole_at_floor(p_roster pg_catalog.jsonb) RETURNS pg_catalog.bool
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM pg_catalog.jsonb_array_elements(COALESCE(p_roster -> 'others', '[]'::pg_catalog.jsonb)) e
    WHERE public.approval_id_may_decide(e ->> 'user_id')
      AND COALESCE(public.bank_control_rank(e ->> 'role'), 0) >= public.bank_control_rank('admin')
      AND (e ->> 'is_active') = 'true'
      AND COALESCE(e ->> 'suspended', 'false') = 'false'
      AND COALESCE(pg_catalog.lower(e ->> 'status'), 'active') = 'active')
$$;

-- 877's decision guard, unchanged but for approval_id_may_decide: on an approval (a rejection keeps its role check
-- alone) and on who counts as another approver.
SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.bank_rule_decision_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  ch RECORD;
  required pg_catalog.text;
  own_rank pg_catalog.int4;
  only_proposer pg_catalog.bool;
BEGIN
  NEW.decided_at := pg_catalog.now();
  SELECT c.* INTO ch FROM public.bank_rule_changes c WHERE c.id = NEW.change_id AND c.company_id = NEW.company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'bank_rule_change_decisions: change % not found in company %', NEW.change_id, NEW.company_id
      USING ERRCODE = '23503';
  END IF;
  IF ch.status <> 'pending' OR EXISTS (SELECT 1 FROM public.bank_rule_change_decisions d WHERE d.change_id = ch.id) THEN
    RAISE EXCEPTION 'bank_rule_change_decisions: change % is not awaiting a decision', ch.id USING ERRCODE = '23514';
  END IF;
  IF NEW.decision = 'approved' AND NOT public.approval_id_may_decide(NEW.decided_by) THEN
    RAISE EXCEPTION 'bank_rule_change_decisions: % cannot approve', NEW.decided_by USING ERRCODE = '23514';
  END IF;
  IF NEW.decision = 'superseded' THEN
    -- Only because another change to the same rule landed in this transaction.
    IF ch.rule_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.bank_rule_changes c2
      WHERE c2.company_id = ch.company_id AND c2.rule_id = ch.rule_id AND c2.id <> ch.id
        AND (c2.proposed_at = pg_catalog.now() OR EXISTS (
          SELECT 1 FROM public.bank_rule_change_decisions d2
          WHERE d2.change_id = c2.id AND d2.decision = 'approved' AND d2.decided_at = pg_catalog.now()))
    ) THEN
      RAISE EXCEPTION 'bank_rule_change_decisions: a change is superseded only by another change to its rule'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- Approve or reject: a person in good standing holding the approver role
  -- (bank_rule_approver_role, raised by a manual_journal rule) — or, when only
  -- the proposer holds a raised role, the admin floor (bankRuleApprovers.ts's
  -- fallback: otherwise the change could never be decided). The roster is
  -- approval_company_other_members, which answers only for the caller.
  required := public.bank_rule_approver_role(NEW.company_id);
  own_rank := public.bank_control_member_rank(NEW.company_id, NEW.decided_by);
  IF public.bank_control_rank(required) > public.bank_control_rank('admin') THEN
    WITH everyone AS (
      SELECT m.user_id, COALESCE(public.bank_control_rank(m.role), 0) AS rank
      FROM public.approval_company_other_members(NEW.company_id, NEW.decided_by) m
      WHERE public.approval_id_may_decide(m.user_id) AND m.is_active IS TRUE AND m.suspended_at IS NULL AND COALESCE(pg_catalog.lower(m.status), 'active') = 'active'
      UNION ALL SELECT NEW.decided_by, own_rank)
    SELECT NOT EXISTS (SELECT 1 FROM everyone e WHERE e.user_id <> ch.proposed_by AND e.rank >= public.bank_control_rank(required))
       AND EXISTS (SELECT 1 FROM everyone e WHERE e.user_id = ch.proposed_by AND e.rank >= public.bank_control_rank(required))
      INTO only_proposer;
    IF only_proposer THEN required := 'admin'; END IF;
  END IF;
  IF own_rank < public.bank_control_rank(required) THEN
    RAISE EXCEPTION 'bank_rule_change_decisions: % does not hold the % role or above, in good standing, in this company',
      NEW.decided_by, required USING ERRCODE = '23514';
  END IF;
  -- Not the proposer — except as the sole approver, recorded with the roster.
  IF NEW.decided_by = ch.proposed_by THEN
    IF NEW.roster_snapshot IS DISTINCT FROM public.approval_roster_snapshot(NEW.company_id, NEW.decided_by) THEN
      RAISE EXCEPTION 'bank_rule_change_decisions: the proposer of a change cannot decide it (roster_snapshot is not the company roster now)'
        USING ERRCODE = '23514';
    END IF;
    IF NOT public.bank_control_sole_at_floor(NEW.roster_snapshot) THEN
      RAISE EXCEPTION 'bank_rule_change_decisions: another active member could decide, so the proposer cannot'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.roster_snapshot IS NOT NULL THEN
    RAISE EXCEPTION 'bank_rule_change_decisions: a roster is recorded only for a sole approver' USING ERRCODE = '23514';
  END IF;
  IF NEW.decision = 'approved' THEN
    IF ch.kind = 'create' THEN
      IF NEW.rule_id IS NULL OR EXISTS (SELECT 1 FROM public.bank_categorisation_rules r WHERE r.id = NEW.rule_id) THEN
        RAISE EXCEPTION 'bank_rule_change_decisions: an approved creation names the new id of the rule it creates'
          USING ERRCODE = '23514';
      END IF;
    ELSE
      IF NEW.rule_id IS DISTINCT FROM ch.rule_id THEN
        RAISE EXCEPTION 'bank_rule_change_decisions: an approval names the rule its change is to' USING ERRCODE = '23514';
      END IF;
      -- Stale: the rule moved since the change was proposed.
      IF ch.before IS DISTINCT FROM public.bank_rule_current(ch.company_id, ch.rule_id) THEN
        RAISE EXCEPTION 'bank_rule_change_decisions: rule % changed since this change was proposed', ch.rule_id
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END
$$;

-- 712's and 865's backstops, unchanged but for the import exemption: the importer's own rank stands in for an approver
-- there, so an open bill or invoice brought in by a user who may approve nothing is judged like any other. One paid in
-- full owes nothing and imports for anyone, and a job with no session user is as before.
SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.supplier_invoice_approval_gate()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_enabled_at pg_catalog.timestamptz;
BEGIN
  IF COALESCE(NEW.status, '') IN ('draft', 'pending_approval', 'cancelled') THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND COALESCE(OLD.status, '') NOT IN ('draft', 'pending_approval', 'cancelled') THEN
    RETURN NULL;
  END IF;
  IF COALESCE(pg_catalog.current_setting('isaflow.approval_gate_exempt', true), '') = 'import'
     AND (auth.uid() IS NULL OR public.approval_id_may_decide(auth.uid()::pg_catalog.text)
          OR COALESCE(NEW.amount_paid, 0) >= COALESCE(NEW.total_amount, 0)) THEN
    RETURN NULL;
  END IF;

  SELECT ae.enabled_at INTO v_enabled_at
  FROM public.approval_enforcement ae
  WHERE ae.company_id = NEW.company_id AND ae.document_type = 'supplier_invoice';
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF NOT public.approval_supplier_invoice_rule_matches(
    NEW.company_id, public.approval_supplier_invoice_gate_amount(NEW.total_amount, NEW.functional_total)) THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.approval_requests ar
    WHERE ar.company_id = NEW.company_id AND ar.document_type = 'supplier_invoice'
      AND ar.document_id = NEW.id AND ar.status = 'approved'
      AND ar.decided_at >= v_enabled_at
      AND ar.document_digest = public.approval_document_digest(NEW.company_id, 'supplier_invoice', NEW.id)
  ) THEN
    RETURN NULL;
  END IF;

  RAISE EXCEPTION 'R035_APPROVAL_REQUIRED: supplier invoice % cannot enter the AP population without an approval for its current content', NEW.id
    USING HINT = 'Raise an approval request and have it approved, then approve the invoice.';
END
$$;

SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.customer_invoice_approval_gate()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_enabled_at pg_catalog.timestamptz;
  v_demanded pg_catalog.int4;
BEGIN
  IF COALESCE(NEW.status, '') IN ('draft', 'pending_approval', 'cancelled') THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND COALESCE(OLD.status, '') NOT IN ('draft', 'pending_approval', 'cancelled') THEN
    RETURN NULL;
  END IF;
  IF COALESCE(pg_catalog.current_setting('isaflow.approval_gate_exempt', true), '') = 'import'
     AND (auth.uid() IS NULL OR public.approval_id_may_decide(auth.uid()::pg_catalog.text)
          OR COALESCE(NEW.amount_paid, 0) >= COALESCE(NEW.total_amount, 0)) THEN
    RETURN NULL;
  END IF;

  SELECT ae.enabled_at INTO v_enabled_at
  FROM public.approval_enforcement ae
  WHERE ae.company_id = NEW.company_id AND ae.document_type = 'customer_invoice';
  IF NOT FOUND THEN RETURN NULL; END IF;

  v_demanded := public.approval_rule_strictest_rank(
    NEW.company_id, 'customer_invoice',
    public.approval_customer_invoice_gate_amount(NEW.total_amount, NEW.functional_total));
  IF v_demanded IS NULL THEN RETURN NULL; END IF;

  IF EXISTS (
    SELECT 1 FROM public.approval_requests ar
    LEFT JOIN public.approval_rules rl ON rl.id = ar.rule_id AND rl.company_id = ar.company_id
    WHERE ar.company_id = NEW.company_id AND ar.document_type = 'customer_invoice'
      AND ar.document_id = NEW.id AND ar.status = 'approved'
      AND ar.decided_at >= v_enabled_at
      AND ar.document_digest = public.approval_document_digest(NEW.company_id, 'customer_invoice', NEW.id)
      AND COALESCE(ar.required_role, rl.approver_role) IS NOT NULL
      AND public.approval_required_rank(COALESCE(ar.required_role, rl.approver_role)) >= v_demanded
  ) THEN
    RETURN NULL;
  END IF;

  RAISE EXCEPTION 'R035_APPROVAL_REQUIRED: customer invoice % cannot enter the AR population without an approval for its current content', NEW.id
    USING HINT = 'Raise an approval request and have it approved, then approve the invoice.';
END
$$;

-- 876's reading of "verified": the latest verification counts only when its verifier may approve. So one made by a user
-- who may not stays without effect, also when the details it was made on come back.
SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.supplier_bank_verified(p_company_id pg_catalog.uuid, p_supplier_id pg_catalog.uuid)
RETURNS pg_catalog.bool
LANGUAGE sql STABLE
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT public.approval_id_may_decide(v.verified_by) AND v.fingerprint = public.supplier_bank_fingerprint(s.bank_name, s.bank_account_number, s.bank_branch_code,
                                                            s.bank_account_type, s.bank_account_holder)
    FROM public.suppliers s
    JOIN LATERAL (
      SELECT x.fingerprint, x.verified_by FROM public.supplier_bank_verifications x
      WHERE x.company_id = s.company_id AND x.supplier_id = s.id
      ORDER BY x.seq DESC LIMIT 1
    ) v ON true
    WHERE s.company_id = p_company_id AND s.id = p_supplier_id
  ), false)
$$;

-- Approving a tax directive, and lengthening an approved one (the undo of a leaver exit), take a user who may approve.
-- The app asks first (taxDirectiveApprover, taxDirectiveLeaverUndo); this holds for every release on this schema.
SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.tax_directive_decider_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  approves pg_catalog.bool := NEW.status = 'approved'
    AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'approved' OR NEW.approved_by IS DISTINCT FROM OLD.approved_by);
  lengthens pg_catalog.bool := TG_OP = 'UPDATE' AND NEW.status = 'approved' AND OLD.expiry_date IS NOT NULL
    AND (NEW.expiry_date IS NULL OR NEW.expiry_date > OLD.expiry_date);
BEGIN
  IF ((approves OR lengthens) AND auth.uid() IS NOT NULL AND NOT public.approval_id_may_decide(auth.uid()::pg_catalog.text))
     OR (approves AND NEW.approved_by IS NOT NULL AND NOT public.approval_id_may_decide(NEW.approved_by::pg_catalog.text)) THEN
    RAISE EXCEPTION 'this user account cannot approve' USING ERRCODE = 'RA002';
  END IF;
  RETURN NEW;
END
$$;
SELECT pg_temp.m1065_time_left();
CREATE TRIGGER trg_tax_directive_decider_guard BEFORE INSERT OR UPDATE ON public.tax_directives
  FOR EACH ROW EXECUTE FUNCTION public.tax_directive_decider_guard();

-- The definers: 1050's raise and decide, 872's rebind, writing the actor as text (see the header). CREATE OR REPLACE
-- keeps owner and grants (asserted below).
SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.approval_request_raise(p_company_id uuid, p_document_type text, p_document_id uuid, p_rule_id uuid, p_requested_by text)
 RETURNS SETOF approval_requests
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_doc record;
  v_rule public.approval_rules;
  -- 1050 (W18): the requester as every stored id spells it. Every use below reads this.
  v_requested_by pg_catalog.text := pg_catalog.lower(p_requested_by);
BEGIN
  IF public.approval_request_session_actor() = 'impersonation' THEN
    RAISE EXCEPTION 'This action cannot be taken while impersonating another user. End the impersonation and act as yourself.'
      USING ERRCODE = 'RA003';
  END IF;
  PERFORM public.approval_request_assert_caller(p_company_id, v_requested_by, true);
  -- 1050 (Codex review): an id the company holds under two spellings is ambiguous: the subject check compares uuids,
  -- so an upper-cased twin's session would otherwise act with the lower-cased row's role. Refused before any role read.
  -- 1065: refused only when two memberships lower to the id; a sole member stored with an upper-case letter acts.
  IF (SELECT pg_catalog.count(*) FROM public.company_users cu
       WHERE cu.company_id = p_company_id AND pg_catalog.lower(cu.user_id) = v_requested_by) > 1 THEN
    RAISE EXCEPTION 'R035_APPROVAL_REQUEST_FORGED: this user id is held by more than one membership of this company, differing only in case'
      USING ERRCODE = 'RA009';
  END IF;
  SELECT f.* INTO v_doc FROM public.approval_request_document_facts(p_company_id, p_document_type, p_document_id) f
  WHERE public.approval_request_caller_sees(p_company_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No % % exists for this company', p_document_type, p_document_id USING ERRCODE = 'RA006';
  END IF;
  PERFORM public.approval_request_assert_write_role(p_company_id, v_requested_by, true);
  v_rule := public.approval_request_bindable_rule(p_company_id, p_document_type, p_document_id, v_doc.amount, p_rule_id);
  IF v_rule.id IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    INSERT INTO public.approval_requests (company_id, rule_id, document_type, document_id, document_reference, amount,
      requested_by, required_role, document_digest, content_authors, approver_roster)
    VALUES (p_company_id, v_rule.id, p_document_type, p_document_id, v_doc.reference, v_doc.amount,
      v_requested_by, v_rule.approver_role, v_doc.digest,
      public.approval_document_authors(p_company_id, p_document_type, p_document_id),
      (SELECT public.approval_roster_snapshot(p_company_id, v_requested_by)
       WHERE EXISTS (SELECT 1 FROM public.approval_enforcement ae
                     WHERE ae.company_id = p_company_id AND ae.document_type = p_document_type)))
    RETURNING *;
END
$$;

SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.approval_request_rebind(p_company_id uuid, p_request_id uuid, p_rule_id uuid, p_requested_by text)
 RETURNS SETOF approval_requests
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_row public.approval_requests;
  v_doc record;
  v_rule public.approval_rules;
  v_current pg_catalog.text;
  v_changed pg_catalog.bool;
  -- 1065: the requester lowered once, as raise (1050) does; every use below reads this, so a stored requester is
  -- canonical (872 cast it to uuid, which lowered it).
  v_requested_by pg_catalog.text := pg_catalog.lower(p_requested_by);
BEGIN
  IF public.approval_request_session_actor() = 'impersonation' THEN
    RAISE EXCEPTION 'This action cannot be taken while impersonating another user. End the impersonation and act as yourself.'
      USING ERRCODE = 'RA003';
  END IF;
  PERFORM public.approval_request_assert_caller(p_company_id, v_requested_by, true);
  -- 1065, as raise (1050): an id the company holds under two spellings (two memberships lowering to it) is ambiguous.
  -- Refused before any role read.
  IF (SELECT pg_catalog.count(*) FROM public.company_users cu
       WHERE cu.company_id = p_company_id AND pg_catalog.lower(cu.user_id) = v_requested_by) > 1 THEN
    RAISE EXCEPTION 'R035_APPROVAL_REQUEST_FORGED: this user id is held by more than one membership of this company, differing only in case'
      USING ERRCODE = 'RA009';
  END IF;
  IF NOT public.approval_request_caller_sees(p_company_id) THEN
    RETURN;
  END IF;
  PERFORM public.approval_request_assert_write_role(p_company_id, v_requested_by, true);
  SELECT ar.* INTO v_row FROM public.approval_requests ar
  WHERE ar.id = p_request_id AND ar.company_id = p_company_id AND ar.status = 'pending'
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT f.* INTO v_doc FROM public.approval_request_document_facts(p_company_id, v_row.document_type, v_row.document_id) f;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No % % exists for this company', v_row.document_type, v_row.document_id USING ERRCODE = 'RA006';
  END IF;
  IF p_rule_id IS NOT NULL THEN
    -- A rule deactivated since the TypeScript chose it binds nothing: the
    -- request keeps its binding and its content is still re-stamped, as the
    -- direct UPDATE did (COALESCE below keeps rule_id and required_role).
    v_rule := public.approval_request_bindable_rule(p_company_id, v_row.document_type, v_row.document_id, v_doc.amount, p_rule_id);
  END IF;
  IF v_rule.id IS NOT NULL THEN
    SELECT COALESCE(v_row.required_role, rl.approver_role, 'admin') INTO v_current
    FROM (SELECT 1) one
    LEFT JOIN public.approval_rules rl ON rl.id = v_row.rule_id AND rl.company_id = v_row.company_id;
    IF public.approval_required_rank(v_rule.approver_role) < public.approval_required_rank(v_current) THEN
      RAISE EXCEPTION 'R035_APPROVAL_REQUEST_FORGED: a pending request may only be re-bound to a stricter rule'
        USING ERRCODE = 'RA009';
    END IF;
  END IF;
  v_changed := v_row.document_digest IS DISTINCT FROM v_doc.digest;
  RETURN QUERY
    UPDATE public.approval_requests ar SET
      rule_id = COALESCE(v_rule.id, ar.rule_id),
      required_role = COALESCE(v_rule.approver_role, ar.required_role),
      amount = v_doc.amount,
      document_reference = v_doc.reference,
      document_digest = v_doc.digest,
      content_authors = CASE WHEN v_changed
                             THEN public.approval_document_authors(ar.company_id, ar.document_type, ar.document_id)
                             ELSE ar.content_authors END,
      past_requesters = CASE WHEN v_changed AND pg_catalog.lower(ar.requested_by) <> v_requested_by
                             THEN pg_catalog.array_append(ar.past_requesters, ar.requested_by) ELSE ar.past_requesters END,
      requested_by = CASE WHEN v_changed THEN v_requested_by ELSE ar.requested_by END,
      requested_at = CASE WHEN v_changed THEN pg_catalog.now() ELSE ar.requested_at END,
      approver_roster = CASE WHEN v_changed THEN (
        SELECT public.approval_roster_snapshot(p_company_id, v_requested_by)
        WHERE EXISTS (SELECT 1 FROM public.approval_enforcement ae
                      WHERE ae.company_id = p_company_id AND ae.document_type = ar.document_type)
      ) ELSE ar.approver_roster END
    WHERE ar.id = p_request_id AND ar.company_id = p_company_id AND ar.status = 'pending'
    RETURNING ar.*;
END
$$;

SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.approval_request_decide(p_company_id uuid, p_request_id uuid, p_decision text, p_decided_by text, p_notes text, p_expected_digest text)
 RETURNS SETOF approval_requests
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_actor pg_catalog.text := public.approval_request_session_actor();
  -- 1050 (W18): the decider lowered once; every comparison below reads this. 1065: the stored ids are compared lowered
  -- too (requested_by, past_requesters and the authors are TEXT now and need not be uuid text).
  v_decided_by pg_catalog.text := pg_catalog.lower(p_decided_by);
  v_row public.approval_requests;
  v_is_self pg_catalog.bool;
  v_rule_id pg_catalog.uuid;
  v_rule_role pg_catalog.text;
  v_demanded pg_catalog.text;
  v_decider_role pg_catalog.text;
  v_member_id pg_catalog.text;
  v_enforced pg_catalog.bool;
  v_live_authors pg_catalog.text[];
  v_doc record;
  v_expected pg_catalog.text := NULLIF(p_expected_digest, '');
BEGIN
  -- assertDecidingSession: a Login-as session, or one that cannot be ruled
  -- out as one, decides nothing — approve or reject.
  IF v_actor <> 'self' THEN
    RAISE EXCEPTION '%', CASE v_actor
      WHEN 'impersonation' THEN 'Approval decisions cannot be made while impersonating another user. End the impersonation and decide as yourself.'
      ELSE 'Approval decisions are refused: this session cannot confirm it is not an impersonation.' END
      USING ERRCODE = 'RA003';
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'R035_APPROVAL_REQUEST_FORGED: a decision is approved or rejected' USING ERRCODE = 'RA009';
  END IF;
  PERFORM public.approval_request_assert_caller(p_company_id, v_decided_by, false);
  -- 1050 (Codex review): an id the company holds under two spellings is ambiguous: the subject check compares uuids,
  -- so an upper-cased twin's session would otherwise act with the lower-cased row's role. Refused before any role read.
  -- 1065: refused only when two memberships lower to the id; a sole member stored with an upper-case letter acts.
  IF (SELECT pg_catalog.count(*) FROM public.company_users cu
       WHERE cu.company_id = p_company_id AND pg_catalog.lower(cu.user_id) = v_decided_by) > 1 THEN
    RAISE EXCEPTION 'R035_APPROVAL_REQUEST_FORGED: this user id is held by more than one membership of this company, differing only in case'
      USING ERRCODE = 'RA009';
  END IF;
  IF NOT public.approval_request_caller_sees(p_company_id) THEN
    RETURN;
  END IF;
  -- withWriteAccess gates approve AND reject (a withdrawal included).
  PERFORM public.approval_request_assert_write_role(p_company_id, v_decided_by, false);

  SELECT ar.* INTO v_row FROM public.approval_requests ar
  WHERE ar.id = p_request_id AND ar.company_id = p_company_id AND ar.status = 'pending'
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_is_self := pg_catalog.lower(v_row.requested_by) = v_decided_by;

  -- Rejecting your own request is a withdrawal: no authority needed.
  IF NOT (v_is_self AND p_decision = 'rejected') THEN
    -- The one rule for every document type (see the header), before any other: no approval of anyone's request, so no
    -- sole-approver exception either. A rejection goes on to the role checks below.
    IF p_decision = 'approved' AND NOT public.approval_id_may_decide(v_decided_by) THEN
      RAISE EXCEPTION 'This account can create and edit documents but cannot approve; another member with the approver role must approve.'
        USING ERRCODE = 'RA002';
    END IF;

    SELECT rl.id, rl.approver_role INTO v_rule_id, v_rule_role
    FROM public.approval_rules rl WHERE rl.id = v_row.rule_id AND rl.company_id = p_company_id;
    v_rule_role := COALESCE(v_rule_role, 'admin');
    -- The ratchet (669): the higher of the snapshot and the bound rule's live role.
    v_demanded := CASE WHEN v_row.required_role IS NOT NULL
                         AND public.approval_required_rank(v_row.required_role) > public.approval_required_rank(v_rule_role)
                       THEN v_row.required_role ELSE v_rule_role END;
    -- The session's own membership, exactly (1065); v_member_id is the stored id, as users.id spells it.
    SELECT cu.role::pg_catalog.text, cu.user_id::pg_catalog.text INTO v_decider_role, v_member_id
    FROM public.company_users cu WHERE cu.company_id = p_company_id AND cu.user_id = auth.uid();
    v_enforced := EXISTS (SELECT 1 FROM public.approval_enforcement ae
                          WHERE ae.company_id = v_row.company_id AND ae.document_type = v_row.document_type);

    -- contentAuthorRefusal: an author of the content never approves.
    IF p_decision = 'approved' AND NOT v_is_self THEN
      v_live_authors := public.approval_document_authors(v_row.company_id, v_row.document_type, v_row.document_id);
      IF v_live_authors IS NULL THEN
        IF EXISTS (SELECT 1 FROM pg_catalog.unnest(v_row.past_requesters) x(id) WHERE pg_catalog.lower(x.id) = v_decided_by) THEN
          RAISE EXCEPTION 'You cannot approve an approval request you raised for an earlier version of this document'
            USING ERRCODE = 'RA001';
        END IF;
      ELSIF EXISTS (SELECT 1 FROM pg_catalog.unnest(v_live_authors || COALESCE(v_row.content_authors, '{}'::pg_catalog.text[])) x(id)
                   WHERE pg_catalog.lower(x.id) = v_decided_by) THEN
        RAISE EXCEPTION 'You cannot approve this request: you authored the content it covers.' USING ERRCODE = 'RA001';
      END IF;
    END IF;

    -- K-043 with the sole-approver exception (Q2).
    IF v_is_self THEN
      IF v_decider_role IS NULL THEN
        RAISE EXCEPTION 'You cannot approve an approval request you raised yourself while another member can approve it'
          USING ERRCODE = 'RA001';
      END IF;
      IF NOT v_enforced THEN
        RAISE EXCEPTION 'You cannot approve an approval request you raised yourself unless approval enforcement is on for this document type'
          USING ERRCODE = 'RA001';
      END IF;
      IF v_row.approver_roster IS NULL
         OR v_row.approver_roster IS DISTINCT FROM public.approval_roster_snapshot(p_company_id, v_decided_by) THEN
        RAISE EXCEPTION 'You cannot approve an approval request you raised yourself — the company members or roles changed since it was raised'
          USING ERRCODE = 'RA001';
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.approval_company_other_members(p_company_id, v_decided_by) m
        WHERE public.approval_id_may_decide(m.user_id) AND m.is_active IS TRUE AND m.suspended_at IS NULL
          AND (m.status IS NULL OR pg_catalog.lower(m.status) = 'active')
          AND public.approval_actor_rank(m.role) >= public.approval_required_rank(v_demanded)
      ) THEN
        RAISE EXCEPTION 'You cannot approve an approval request you raised yourself while another member can approve it'
          USING ERRCODE = 'RA001';
      END IF;
    END IF;

    IF v_row.rule_id IS NOT NULL AND v_rule_id IS NULL THEN
      RAISE EXCEPTION 'This approval names a rule that does not belong to this company and cannot be decided'
        USING ERRCODE = 'RA002';
    END IF;
    IF v_decider_role IS NULL THEN
      RAISE EXCEPTION 'You have no role in this company and cannot decide approvals' USING ERRCODE = 'RA002';
    END IF;
    IF public.approval_actor_rank(v_decider_role) < public.approval_required_rank(v_demanded) THEN
      RAISE EXCEPTION 'This approval requires the % role', v_demanded USING ERRCODE = 'RA002';
    END IF;
  END IF;

  -- assertDocumentUnchanged: the document exists, and the digest the approver
  -- was shown, the one raised for and the live one all agree.
  IF p_decision = 'approved' THEN
    SELECT f.* INTO v_doc FROM public.approval_request_document_facts(p_company_id, v_row.document_type, v_row.document_id) f;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'No % % exists for this company', v_row.document_type, v_row.document_id USING ERRCODE = 'RA006';
    END IF;
    IF v_row.document_digest IS NOT NULL AND v_expected IS NULL THEN
      RAISE EXCEPTION 'Approving request % requires expectedDigest — the document digest you were shown.', p_request_id
        USING ERRCODE = 'RA005';
    END IF;
    IF v_expected IS DISTINCT FROM v_row.document_digest OR v_row.document_digest IS DISTINCT FROM v_doc.digest THEN
      RAISE EXCEPTION 'The document changed after approval request % was raised. Submit it for approval again.', p_request_id
        USING ERRCODE = 'RA004';
    END IF;
  END IF;

  UPDATE public.approval_requests ar SET
    status = p_decision,
    decided_by = v_decided_by,
    decided_at = pg_catalog.now(),
    decision_notes = p_notes
  WHERE ar.id = p_request_id AND ar.company_id = p_company_id AND ar.status = 'pending'
  RETURNING ar.* INTO v_row;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF v_is_self AND p_decision = 'approved' THEN
    INSERT INTO public.audit_log (company_id, user_id, action, entity_type, entity_id, entity_ref, changes)
    VALUES (p_company_id, v_member_id, 'approve', 'approval_request', v_row.id, v_row.document_reference,
      pg_catalog.jsonb_build_object('fields', '[]'::pg_catalog.jsonb, 'metadata',
        pg_catalog.jsonb_build_object(
          'selfApproval', 'sole_approver', 'requiredRole', v_demanded,
          'approverRoster', COALESCE(v_row.approver_roster::pg_catalog.text, 'null'),
          'documentType', v_row.document_type, 'documentId', v_row.document_id::pg_catalog.text)
        || CASE WHEN v_row.document_digest IS NOT NULL
                THEN pg_catalog.jsonb_build_object('documentDigest', v_row.document_digest)
                ELSE '{}'::pg_catalog.jsonb END));
  END IF;
  RETURN NEXT v_row;
END
$$;

-- The list's requester / decider name. They are stored lower-case, and 714's definer matches a member exactly (budget
-- controls use it as a membership test, so it is not widened): find the member's stored id first. Not a definer: it
-- reads other members through approval_company_other_members, which answers only for the session and its company.
SELECT pg_temp.m1065_time_left();
CREATE OR REPLACE FUNCTION public.approval_list_member_name(p_company_id pg_catalog.uuid, p_user_id pg_catalog.text)
 RETURNS pg_catalog.text
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
  SELECT CASE WHEN p_user_id IS NULL OR auth.uid() IS NULL THEN NULL
    ELSE public.approval_company_member_name(p_company_id,
      CASE WHEN pg_catalog.lower(p_user_id) = pg_catalog.lower(auth.uid()) THEN auth.uid()
           ELSE COALESCE((SELECT m.user_id FROM public.approval_company_other_members(p_company_id, auth.uid()) m
                          WHERE pg_catalog.lower(m.user_id) = pg_catalog.lower(p_user_id)), p_user_id) END) END
$$;
SELECT pg_temp.m1065_time_left();
REVOKE ALL ON FUNCTION public.approval_list_member_name(pg_catalog.uuid, pg_catalog.text) FROM PUBLIC;
SELECT pg_temp.m1065_time_left();
GRANT EXECUTE ON FUNCTION public.approval_list_member_name(pg_catalog.uuid, pg_catalog.text) TO app_user;

SELECT pg_temp.m1065_time_left();
INSERT INTO public.app_definer_reviews (signature, writes, body_md5)
SELECT v.signature, v.writes, public.app_definer_hash(v.signature::pg_catalog.regprocedure)
  FROM (VALUES
    ('approval_request_decide(uuid,uuid,text,text,text,text)', 'approval_requests, audit_log (R-035)'),
    ('approval_request_raise(uuid,text,uuid,uuid,text)', 'approval_requests (R-035)'),
    ('approval_request_rebind(uuid,uuid,uuid,text)', 'approval_requests (R-035)'),
    ('approval_company_other_members(uuid,text)', 'nothing (read)'),
    ('customer_invoice_approval_gate()', 'trigger: refuses, writes nothing'),
    ('supplier_invoice_approval_gate()', 'trigger: refuses, writes nothing')
  ) AS v(signature, writes)
ON CONFLICT (signature) DO UPDATE SET writes = EXCLUDED.writes, body_md5 = EXCLUDED.body_md5;

-- Whoever owns a function that calls one of these runs it when the caller is a definer, directly or through another
-- function (raise, rebind and decide read the authors), and that owner need not be the role migrating. The functions
-- created here start without the grants their predecessors had, so each such owner is granted EXECUTE by name; one that
-- cannot be granted halts, since the next raise would fail.
SELECT pg_temp.m1065_time_left();
DO $$
DECLARE
  g RECORD;
BEGIN
  FOR g IN
    WITH RECURSIVE made AS (
      SELECT p.oid, p.proname FROM pg_catalog.pg_proc p
       WHERE p.pronamespace = 'public'::pg_catalog.regnamespace AND p.proname IN (
         'approval_id_may_decide', 'approval_add_author', 'approval_document_authors', 'approval_document_authors_pre_payroll_951',
         'approval_supplier_payment_authors', 'approval_request_assert_caller', 'approval_request_insert_guard',
         'approval_request_caller_sees', 'approval_request_assert_write_role', 'approval_company_other_members',
         'approval_roster_snapshot', 'supplier_bank_verification_guard', 'approval_enforcement_bank_baseline',
         'bank_control_sole_at_floor', 'bank_rule_decision_guard', 'supplier_invoice_approval_gate',
         'customer_invoice_approval_gate', 'supplier_bank_verified', 'tax_directive_decider_guard', 'approval_request_raise',
         'approval_request_rebind', 'approval_request_decide', 'approval_list_member_name')
    ), calls(made, caller, proname, proowner) AS (
      SELECT m.oid, p.oid, p.proname, p.proowner FROM made m
        JOIN pg_catalog.pg_proc p ON p.pronamespace = 'public'::pg_catalog.regnamespace AND p.prosrc ~ ('\m' || m.proname || '\(')
      UNION
      SELECT c.made, p.oid, p.proname, p.proowner FROM calls c
        JOIN pg_catalog.pg_proc p ON p.pronamespace = 'public'::pg_catalog.regnamespace AND p.prosrc ~ ('\m' || c.proname || '\(')
    )
    SELECT DISTINCT c.made, c.made::pg_catalog.regprocedure AS sig, c.proowner, c.proowner::pg_catalog.regrole AS owner
      FROM calls c WHERE NOT pg_catalog.has_function_privilege(c.proowner, c.made, 'EXECUTE')
  LOOP
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO %s', g.sig, g.owner);
    IF NOT pg_catalog.has_function_privilege(g.proowner, g.made, 'EXECUTE') THEN
      RAISE EXCEPTION '1065: %, which owns a function that calls %, cannot execute it', g.owner, g.sig;
    END IF;
  END LOOP;
END $$;

SELECT pg_temp.m1065_time_left();

-- The closing halts: a uuid actor or author column left, a definer not registered with its hash or not pinning its search
-- path, PUBLIC execute or app_user unable to execute on a function this replaced.
DO $$
DECLARE
  v_left pg_catalog.text;
  d RECORD;
BEGIN
  SELECT pg_catalog.string_agg(table_name || '.' || column_name, ', ' ORDER BY table_name, column_name) INTO v_left
    FROM information_schema.columns
   WHERE table_schema = 'public' AND udt_name IN ('uuid', '_uuid')
     AND (column_name IN ('content_authors', 'past_requesters', 'bank_details_setters')
          OR (table_name IN ('supplier_invoices', 'supplier_payments', 'customer_payments', 'credit_notes', 'recurring_invoices',
                             'customer_write_offs', 'accounting_adjustments', 'supplier_payment_batches', 'recurring_journals',
                             'vat_adjustments', 'approval_requests')
              AND column_name IN ('created_by', 'approved_by', 'cancelled_by', 'processed_by', 'confirmed_by', 'requested_by', 'decided_by')));
  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION '1065: uuid actor or author columns left: %', v_left;
  END IF;
  FOR d IN SELECT * FROM (VALUES
      ('approval_request_decide(uuid,uuid,text,text,text,text)'),
      ('approval_request_raise(uuid,text,uuid,uuid,text)'),
      ('approval_request_rebind(uuid,uuid,uuid,text)'),
      ('approval_company_other_members(uuid,text)'),
      ('customer_invoice_approval_gate()'), ('supplier_invoice_approval_gate()')) AS x(sig) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = d.sig::pg_catalog.regprocedure AND p.prosecdef
                     AND p.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']) THEN
      RAISE EXCEPTION '1065: % is not a definer pinning its search_path', d.sig;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.app_definer_reviews r
                    WHERE r.signature = d.sig AND r.body_md5 = public.app_definer_hash(d.sig::pg_catalog.regprocedure)) THEN
      RAISE EXCEPTION '1065: the registry row of % does not hold its hash', d.sig;
    END IF;
  END LOOP;
  FOR d IN SELECT * FROM (VALUES
      ('approval_request_decide(uuid,uuid,text,text,text,text)'), ('approval_request_raise(uuid,text,uuid,uuid,text)'),
      ('approval_request_rebind(uuid,uuid,uuid,text)'), ('approval_document_authors(uuid,text,uuid)'),
      ('approval_document_authors_pre_payroll_951(uuid,text,uuid)'), ('approval_supplier_payment_authors(uuid,uuid)'),
      ('approval_company_other_members(uuid,text)'), ('approval_list_member_name(uuid,text)')) AS x(sig) LOOP
    IF pg_catalog.has_function_privilege('public', d.sig, 'EXECUTE') THEN
      RAISE EXCEPTION '1065: PUBLIC can execute %', d.sig;
    END IF;
    IF NOT pg_catalog.has_function_privilege('app_user', d.sig, 'EXECUTE') THEN
      RAISE EXCEPTION '1065: app_user cannot execute %', d.sig;
    END IF;
  END LOOP;
  -- The two author overloads: app_user must be able to call them (pure and append-only, so PUBLIC may too, as 712's).
  FOR d IN SELECT * FROM (VALUES ('approval_add_author(text[],text)'), ('approval_add_author(text[],uuid)')) AS x(sig) LOOP
    IF NOT pg_catalog.has_function_privilege('app_user', d.sig, 'EXECUTE') THEN
      RAISE EXCEPTION '1065: app_user cannot execute %', d.sig;
    END IF;
  END LOOP;
END $$;

-- For what the runner still does in this transaction: the tracking row (applyOne).
SELECT pg_temp.m1065_time_left();
