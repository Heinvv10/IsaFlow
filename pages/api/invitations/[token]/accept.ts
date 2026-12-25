// pages/api/invitations/[token]/accept.ts
import type { NextApiHandler } from 'next';
import { withInviteToken, type InviteTokenRequest } from '@/lib/auth/withInviteToken';
import { withErrorHandler } from '@/lib/api-error-handler';
import { adminUpdateUser, signIn, type GoTrueTokenResponse } from '@/lib/auth/gotrue';
import { endRefusedSession } from '@/lib/auth/endRefusedSession';
import { AuthUpstreamUnavailableError, respondToAuthOutage } from '@/lib/auth/authUpstream';
import { sql } from '@/lib/neon';
import { chargeRateLimit, refundRateLimit, withRateLimit } from '@/lib/rateLimit';
import { log } from '@/lib/logger';
import { rollbackFailed } from '@/lib/rollbackFailed';
import { issueInviteSession } from '@/lib/auth/inviteAcceptSession';
import { migrationAdminPool } from '@/lib/auth/migrationAdminPool';
import { requireActiveAccount } from '@/lib/auth/requireActiveAccount';
import {
  accountHasVerifiedFactor, invitationAccountRole, isEstablishedAccount, MIN_NEW_PASSWORD_LENGTH, resolveInvitationAccount,
} from '@/lib/auth/inviteAccount';
import { EMAIL_IN_USE_MESSAGE, upsertInviteeProfile } from '@/lib/auth/inviteeProfile';
import { insertCompanyMembership } from '@/lib/companyMembershipInsert';

/**
 * `firstName` / `lastName` arrive in an anonymous request body. Neither type
 * nor length was asserted before they reached GoTrue user_metadata and
 * `users.first_name` / `users.last_name` (VARCHAR(255)): a non-string bound as
 * JSON text, and an over-long string raised 22001, which escaped as a 500.
 *
 * The cap counts CODE POINTS, not `String.prototype.slice`'s UTF-16 code
 * units. A name of astral characters cut at 255 units ends on a lone high
 * surrogate, which Postgres refuses as `22021 invalid byte sequence for
 * encoding "UTF8"` — the same 500 this guard exists to remove, with 22021
 * substituted for 22001. Spreading into an array iterates by code point, so a
 * surrogate pair is never split. VARCHAR(255) counts characters, and a code
 * point outside the BMP is one character, so 255 of them still fit.
 */
function profileName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const capped = [...value.trim()].slice(0, 255).join('');
  return capped === '' ? null : capped;
}

const MFA_REQUIRED = { code: 'MFA_REQUIRED', message: 'This account uses two-factor authentication. Sign in to accept the invitation.' };

const handler: NextApiHandler = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'POST only' } });
  }
  const tokenHash = (req as InviteTokenRequest).inviteTokenHash;
  const { password } = req.body ?? {};
  const firstName = profileName((req.body ?? {}).firstName);
  const lastName = profileName((req.body ?? {}).lastName);
  // Presence only here. The 10-character floor is a rule about a password being
  // SET, and step 2 below may find that this address already HAS a login, in
  // which case the typed password is proof of ownership of whatever that
  // account was provisioned with. Enforcing the floor up front locked such a
  // person out of the invitation behind a message about a new password.
  if (typeof password !== 'string' || password.length === 0) {
    return res.status(400).json({ success: false, error: { code: 'WEAK_PASSWORD', message: 'Password is required' } });
  }

  // 1. Look up invitation (RLS invites_by_token). gotrue_user_id is NULL when no account held the address at send time.
  const rows = await sql<{
    id: string; email: string; role: string; company_id: string; gotrue_user_id: string | null;
  }>`
    SELECT id, email, role, company_id, gotrue_user_id
    FROM company_invitations
    WHERE token = ${tokenHash} AND accepted_at IS NULL AND expires_at > now()
    LIMIT 1
  `;
  if (rows.length === 0) {
    return res.status(410).json({ success: false, error: { code: 'INVALID_OR_EXPIRED', message: 'Invitation not found, expired, or already accepted' } });
  }
  const inv = rows[0]!;

  // For an address that already has a login, step 3 below turns this endpoint
  // into a password oracle: 401 and 200 tell a guess apart. The token is only
  // ever mailed to the address it authenticates, so the prober is the mailbox
  // owner — but the invitation is a single acceptance, and nothing legitimate
  // needs more than a handful of tries. Keyed on the digest, never the raw
  // token, so the rate-limit table holds no usable invitation secret.
  // Cost 2 of 20 is ten attempts an hour (cost 2 predates R-175's exact shared
  // counter; kept so the live counters keep their meaning).
  //
  // Placed AFTER the 410, not before it: the key is derived from a caller-chosen
  // URL segment, so charging it ahead of the lookup let an unauthenticated
  // caller insert a rate_limit_counters row per invented token. The lookup is
  // what proves the key names a real invitation, and this still precedes every
  // GoTrue call, which is what the cap exists to bound.
  //
  // The limiter writes on its own pool (K-103), never on the invite-token
  // transaction: a thrown path below ROLLBACKs that transaction and the attempt
  // is still counted, and the counter's row lock is not held across the two
  // GoTrue round-trips. The exception is a classified GoTrue outage, which
  // judged no password: it is refunded after the fact (D9, outer catch below).
  const ATTEMPT_COST = 2;
  const ATTEMPTS_PER_HOUR = 10;
  const charge = await chargeRateLimit(`invite-accept:${tokenHash}`, {
    max: ATTEMPTS_PER_HOUR * ATTEMPT_COST, windowSecs: 3600, cost: ATTEMPT_COST,
  });
  if (!charge.admitted) {
    return res.status(429).json({ success: false, error: { code: 'RATE_LIMITED', message: 'Too many attempts for this invitation. Try again later.' } });
  }
  // Hand the units back on the two verdicts below that are reachable ONLY
  // after signIn has already succeeded, so no unauthenticated caller can spend
  // the counter down. Into the window that was charged: after a rollover the
  // units belong to a count that is gone, and the refund is a no-op.
  const refund = () => refundRateLimit(`invite-accept:${tokenHash}`, ATTEMPT_COST, charge.windowStart);


  // 2-4 run on the BYPASSRLS admin role: RLS would refuse the company_users
  //    INSERT (no pre-existing membership to satisfy USING) and `users` is
  //    readable only by auth.uid(), which is empty inside the invite-token
  //    transaction — so the step-2 lookup below would silently see no rows.
  const client = await migrationAdminPool().connect();
  let tok: GoTrueTokenResponse;
  let opened = false;
  let unusable = false;
  try {
    // Never NULL past here: a NULL id would skip the guard below and PUT to /admin/users/null.
    const accountId = await resolveInvitationAccount(inv, password);
    if (accountId === null) {
      return res.status(400).json({ success: false, error: { code: 'WEAK_PASSWORD', message: `Password must be at least ${MIN_NEW_PASSWORD_LENGTH} characters` } });
    }

    // 2. Does this address already hold an established IsaFlow login? A `users`
    //    row is written only by tenant provisioning (after email verification)
    //    and by step 4 below, so its presence means a password already exists.
    //    Invites resolve an EXISTING GoTrue user when adminCreateUser 422s
    //    (src/lib/auth/gotrue.ts), so setting a password here would let whoever
    //    holds the invite link replace the credentials of that person's login
    //    for a company they were never invited to.
    // And a password is SET only on an account still holding the address that nobody has ever signed in to: one an
    // invitation created, or one never even confirmed (invitationAccountRole). A pin may name an account that
    // already held the address (R7-1); one that has signed in, or a confirmed one, proves itself by its own password.
    const role = await invitationAccountRole(inv, accountId);
    if (role === 'mismatch') {
      log.error('invite accept identity mismatch', { inviteId: inv.id, companyId: inv.company_id }, 'auth');
      return res.status(409).json({ success: false, error: { code: 'IDENTITY_MISMATCH', message: 'Invitation does not match this account' } });
    }
    const isEstablished = role === 'sign-in' || await isEstablishedAccount(client, accountId);

    if (!isEstablished) {
      // An account without a `users` row may still carry a second factor (even
      // one adminCreateUser answered from a 422): refuse before the password is set.
      if (await accountHasVerifiedFactor({ userId: accountId })) {
        return res.status(401).json({ success: false, error: MFA_REQUIRED });
      }
      // Brand-new invitee: this invitation is what establishes the login, so
      // the password they type becomes their password — and only here does the
      // strength floor apply, matching register.ts / do-reset-password.ts.
      if (password.length < MIN_NEW_PASSWORD_LENGTH) {
        return res.status(400).json({ success: false, error: { code: 'WEAK_PASSWORD', message: `Password must be at least ${MIN_NEW_PASSWORD_LENGTH} characters` } });
      }
      // email_confirm is not redundant with the `email_confirm: true` that
      // POST /api/invitations passes to adminCreateUser: that call returns
      // early through adminGetUserByEmail on a 422 and never applies it
      // (src/lib/auth/gotrue.ts). An address with a pending, unverified
      // /api/auth/register signup is exactly that case — no `users` row, so
      // !isEstablished, but a GoTrue user that already exists unconfirmed.
      // Without this the password below is overwritten and the signIn that
      // follows fails `email_not_confirmed`, rethrows, and answers 500 on
      // every retry until the invitee's hourly budget is gone. Holding the
      // invitation link is proof of control of the mailbox it was sent to,
      // which is the same proof the verification mail asks for.
      await adminUpdateUser(accountId, {
        password,
        email_confirm: true,
        user_metadata: { first_name: firstName, last_name: lastName },
      });
    }

    // 3. Sign in. For an established account this is the ownership proof — the
    //    acceptor must already know that account's current password.
    try {
      tok = await signIn(inv.email, password);
    } catch (err) {
      // D9: an outage is not a wrong password; the outer catch answers it. For a new invitee the GoTrue
      // password set above has already run; a retry sets it again. No membership or acceptance is written.
      if (err instanceof AuthUpstreamUnavailableError || !isEstablished) throw err;
      log.warn('invite accept rejected: wrong password for existing account', {
        inviteId: inv.id,
        companyId: inv.company_id,
      }, 'auth');
      return res.status(401).json({ success: false, error: { code: 'SIGN_IN_REQUIRED', message: 'This email already has an IsaFlow account. Enter that account\'s password to accept the invitation.' } });
    }
    if (tok.user.id !== accountId) {
      log.error('invite accept identity mismatch', {
        inviteId: inv.id,
        companyId: inv.company_id,
      }, 'auth');
      // Refunded: the cap bounds password GUESSING, and this verdict is only
      // reachable after signIn already succeeded. It is also permanent — an
      // administrator has to repair the invitation — so charging it only
      // locks the rightful invitee out of their own link for an hour.
      await endRefusedSession(tok.access_token, 'invite accept', { inviteId: inv.id });
      await refund();
      return res.status(409).json({ success: false, error: { code: 'IDENTITY_MISMATCH', message: 'Invitation does not match this account' } });
    }
    // An account a platform admin has switched off (users standing: is_active, status, suspended_at) is refused
    // as /api/auth/login refuses it, after the password proved who this is and before anything is written or a
    // session issued: the invitation stays pending, usable if the account is switched on again. Read on `client`
    // (migration_admin), not `sql`: withInviteToken's transaction cannot see the users row (requireActiveAccount).
    // Refunded like the verdicts around it: reachable only after signIn.
    const standing = await requireActiveAccount(tok.user.id, client);
    if (standing) {
      log.warn('invite accept refused: account not in good standing', { inviteId: inv.id, companyId: inv.company_id }, 'auth');
      // The session signIn just opened was never handed out: end it (that session only; endRefusedSession.ts).
      await endRefusedSession(tok.access_token, 'invite accept', { inviteId: inv.id });
      await refund();
      return res.status(403).json({ success: false, error: standing });
    }
    // /api/auth/login withholds the session from an account with a verified
    // second factor until the code is given; a password here must not skip
    // that. Refunded like the verdict above: reachable only after signIn.
    if (isEstablished && await accountHasVerifiedFactor({ accessToken: tok.access_token })) {
      await endRefusedSession(tok.access_token, 'invite accept', { inviteId: inv.id });
      await refund();
      return res.status(401).json({ success: false, error: MFA_REQUIRED });
    }

    // 4. Attach the membership + profile row.
    opened = true; // before BEGIN (R-176): a BEGIN that reached the server but failed here is rolled back too
    await client.query('BEGIN');
    // A competing insert of the same membership at the same instant is retried, not a 500 (companyMembershipInsert.ts).
    await insertCompanyMembership(client, () => client.query(
      // DO UPDATE, not DO NOTHING: POST /api/invitations rewrites `role` on the
      // invitation row when the same address is re-invited, so an existing
      // member kept their old role while the invitation claimed the new one.
      // Never an owner's role (886's company_member_role_is_owner, as the guards). An
      // admin may invite any address at a lesser role, the owner's own, and
      // accepting that demoted the last owner (PR #691 round 5). Still accepted.
      `INSERT INTO company_users (company_id, user_id, role)
       VALUES ($1::uuid, $2, $3)
       ON CONFLICT (company_id, user_id) DO UPDATE SET role = EXCLUDED.role
         WHERE public.company_member_role_is_owner(company_users.role) IS NOT TRUE`,
      [inv.company_id, tok.user.id, inv.role]
    ));
    // The profile row, after the membership (lock order); inviteeProfile.ts.
    const profile = await upsertInviteeProfile(client, { userId: tok.user.id, email: inv.email, firstName, lastName });
    if (profile === 'email_in_use') {
      // 23505 aborted the transaction: roll back first. The membership INSERT above goes with it.
      unusable = await rollbackFailed(client, 'invite accept');
      opened = false;
      log.error('invite accept blocked: email already held by another user row', {
        inviteId: inv.id,
        companyId: inv.company_id,
      }, 'auth');
      await endRefusedSession(tok.access_token, 'invite accept', { inviteId: inv.id });
      await refund();
      return res.status(409).json({ success: false, error: { code: 'EMAIL_IN_USE', message: EMAIL_IN_USE_MESSAGE } });
    }
    // Still pending under THIS token and unexpired, or nothing commits: a revoke,
    // an admin's delete of the user (which cancels it), a re-send (a new token:
    // the old link must stop working) or a competing accept since the lookup
    // above leaves no row to mark, and the membership goes with it. The same
    // re-check as /api/invite/[token].
    const marked = await client.query(
      `UPDATE company_invitations SET accepted_at = now()
        WHERE id = $1::uuid AND token = $2 AND accepted_at IS NULL AND expires_at > now()`,
      [inv.id, tokenHash]
    );
    if (marked.rowCount !== 1) {
      unusable = await rollbackFailed(client, 'invite accept');
      opened = false;
      // Only this attempt's session: a competing accept that won keeps its own (endRefusedSession.ts, scope local).
      await endRefusedSession(tok.access_token, 'invite accept', { inviteId: inv.id });
      return res.status(410).json({ success: false, error: { code: 'INVALID_OR_EXPIRED', message: 'Invitation not found, expired, or already accepted' } });
    }
    await client.query('COMMIT');
    opened = false;
  } catch (err) {
    // The GoTrue calls above run before BEGIN. Rolling back a client with no
    // open transaction only logs `WARNING: there is no transaction in progress`
    // on every GoTrue failure, so ask first.
    if (opened) unusable = await rollbackFailed(client, 'invite accept');
    // D9: a GoTrue outage at step 2 or 3 (both before BEGIN) judged no password: refund, answer 503.
    else if (await respondToAuthOutage(res, err, 'invite accept', refund)) return;
    throw err;
  } finally {
    client.release(unusable); // R-176: a failed ROLLBACK leaves the transaction open; destroy it, do not pool it
  }

  // 5. Set cookies, record the sign-in, pick the landing company
  const landingCompanyId = await issueInviteSession(res, tok, inv.company_id);

  return res.status(200).json({ success: true, data: { userId: tok.user.id, companyId: landingCompanyId } });
};

// withErrorHandler OUTSIDE withInviteToken -- see the note on
// pages/api/invitations/[token]/index.ts. A GoTrue outage rethrows out of the
// handler and must reach the caller as JSON, not as a Next HTML 500.
// D9: the per-token charge is refunded on a GoTrue outage, so a per-IP limit that is NEVER refunded bounds how
// many GoTrue calls one link holder can drive during an outage. Charged before the invite-token transaction opens.
export default withErrorHandler(withRateLimit(withInviteToken(handler), { max: 20, windowSecs: 900 }, 'invite-accept-by-ip'));
