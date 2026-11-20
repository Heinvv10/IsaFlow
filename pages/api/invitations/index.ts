// pages/api/invitations/index.ts
import type { NextApiHandler } from 'next';
import { withAuth, type CompanyAuthedRequest } from '@/lib/auth/withAuth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { withErrorHandler } from '@/lib/api-error-handler';
import { hashInviteToken, mintInviteToken } from '@/lib/auth/inviteToken';
import { adminCreateUser } from '@/lib/auth/gotrue';
import { checkRateLimit } from '@/lib/rateLimit';
import { sql } from '@/lib/neon';
import { sendEmail } from '@/modules/accounting/services/core/emailService';
import { log } from '@/lib/logger';
import { migrationAdminTx } from '@/lib/auth/migrationAdminPool';
import {
  assertCanInvite, InvitationForbiddenError, markInvitationEmailFailed, markInvitationEmailSent,
} from '@/modules/accounting/services/core/userInvitationService';
import { COMPANY_ROLES } from '@/lib/auth/companyRoles';

/** Every company role but owner: this route never sends an owner invitation (Settings → User Access does, owners only). */
const INVITABLE_ROLES: readonly string[] = COMPANY_ROLES.filter((r) => r !== 'owner');

const listInvitations: NextApiHandler = async (req, res) => {
  const { companyId } = req as CompanyAuthedRequest;
  const rows = await sql<{ id: string; email: string; role: string; expires_at: Date; accepted_at: Date | null; created_at: Date }>`
    SELECT id, email, role, expires_at, accepted_at, created_at
    FROM company_invitations
    WHERE company_id = ${companyId}::uuid
    ORDER BY created_at DESC
    LIMIT 100
  `;
  return res.status(200).json({ success: true, data: rows });
};

const createInvitation: NextApiHandler = async (req, res) => {
  const request = req as CompanyAuthedRequest;
  const { companyId, companyRole, user } = request;
  if (!['owner', 'admin'].includes(companyRole)) {
    return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'Only owners and admins can invite' } });
  }

  // Pentest M25: owner/admin can loop this endpoint to exhaust SMTP budget
  // and trigger expensive GoTrue adminCreateUser calls. Cap per tenant.
  if (!(await checkRateLimit(`invitations:company:${companyId}`, { max: 20, windowSecs: 3600 }))) {
    return res.status(429).json({ success: false, error: { code: 'RATE_LIMITED', message: 'Too many invitations. Try again later.' } });
  }

  const { email, role } = req.body ?? {};
  if (typeof email !== 'string' || typeof role !== 'string' || !INVITABLE_ROLES.includes(role)) {
    return res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'email and role required' } });
  }

  const cleanEmail = email.toLowerCase().trim();
  // The raw token goes in the email; only its digest is stored. The other
  // invitation system (userInvitationService) has always stored the digest, and
  // UNIQUE(company_id, email) makes both write the same row — so one encoding.
  const token = mintInviteToken();
  const tokenHash = hashInviteToken(token);
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  // 1 and 3 run on the migration_admin pool (S-07c): an invitation is honoured
  //    by the accept routes on that pool, so no app role may write
  //    company_invitations (migration 930), and the guard trigger's rules are
  //    checked by assertCanInvite against the verified caller. GoTrue (2) is
  //    called between them, holding no connection: that pool is small.
  //
  // 1. Insert invitation row. UNIQUE(company_id, email) means a resend — or a
  //    re-invite of someone who accepted and was later removed — collides with
  //    the row already there, which used to escape as a 500. Refresh it in
  //    place instead: a new token, a new expiry, the role just chosen, and the
  //    accepted/error state cleared. That is the resend the 502 branch below
  //    already promises. The old link stops working, which is what a resend
  //    means. Tenant-scoped by the conflict target, so this can never touch
  //    another company's invitation for the same address.
  //    A refreshed row keeps its old gotrue_user_id until step 3. No accept can
  //    use it meanwhile: the old token died here and the new one is mailed only
  //    after step 3 wrote this request's pin under it (a re-send in between
  //    moves the token, and step 3 answers 409). Revoke deletes only an account
  //    the invitation created (user_metadata.invite_id), never a stale pin's.
  let inv: { id: string; inserted: boolean };
  try {
    inv = await migrationAdminTx('create invitation', async (client) => {
      // No assertNotMember here, unlike createInvitation: this route re-invites
      // a member at another role, which accepting applies (never to an
      // owner's row; PR #691, r035-n1b-members-accept).
      await assertCanInvite(client, companyId, user.id, role);
      const rows = await client.query<{ id: string; inserted: boolean }>(
        `INSERT INTO company_invitations (company_id, email, role, invited_by, token, expires_at)
         VALUES ($1::uuid, $2, $3, $4, $5, $6)
         ON CONFLICT (company_id, email) DO UPDATE SET
           role = EXCLUDED.role,
           invited_by = EXCLUDED.invited_by,
           token = EXCLUDED.token,
           expires_at = EXCLUDED.expires_at,
           accepted_at = NULL,
           email_sent_at = NULL,
           email_error = NULL
         RETURNING id, (xmax = 0) AS inserted`,
        [companyId, cleanEmail, role, user.id, tokenHash, expiresAt],
      );
      return rows.rows[0]!;
    });
  } catch (err) {
    if (err instanceof InvitationForbiddenError) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: err.message } });
    }
    throw err;
  }
  const inviteId = inv.id;

  // 2. Admin-create GoTrue user (email_confirm:true so they can sign in once password is set).
  //    On 422 (already exists) adminCreateUser returns the existing user via lookup.
  //    A new invitation GoTrue could not back is taken back, as the request
  //    transaction's rollback used to; a refreshed one keeps its earlier user.
  let gotrueUser: { id: string };
  try {
    gotrueUser = await adminCreateUser({
      email: cleanEmail,
      email_confirm: true,
      user_metadata: { invite_id: inviteId },
    });
  } catch (err) {
    // Keyed on this request's token too: a concurrent resend that refreshed
    // the row meanwhile owns it now.
    if (inv.inserted) {
      await migrationAdminTx('withdraw invitation', (client) => client.query(
        `DELETE FROM company_invitations
          WHERE id = $1::uuid AND company_id = $2::uuid AND token = $3 AND gotrue_user_id IS NULL`,
        [inviteId, companyId, tokenHash],
      )).catch((withdrawErr: unknown) => log.error('invite withdraw after a GoTrue failure failed',
        { inviteId, error: withdrawErr instanceof Error ? withdrawErr.message : String(withdrawErr) }, 'Invitations'));
    }
    throw err;
  }

  // 3. Stash gotrue_user_id on the invitation for later accept. Keyed on the
  //    token: a concurrent resend replaced it, and its own link is the live one.
  //    No row also when it was cancelled meanwhile (a revoke, or an admin
  //    deleting the invitee's user, which cancels their pending invitations).
  const linked = await migrationAdminTx('invitation gotrue user', (client) => client.query(
    'UPDATE company_invitations SET gotrue_user_id = $3::uuid WHERE id = $1::uuid AND company_id = $2::uuid AND token = $4',
    [inviteId, companyId, gotrueUser.id, tokenHash],
  ));
  if (linked.rowCount !== 1) {
    return res.status(409).json({ success: false, error: { code: 'INVITATION_SUPERSEDED',
      message: 'This invitation was re-sent or cancelled while it was being created, so no email was sent. '
        + 'Check the pending invitations and send it again if it is still needed.' } });
  }

  // 4. Company name for the email
  const [company] = await sql<{ name: string }>`SELECT name FROM companies WHERE id = ${companyId}::uuid`;
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://app.isaflow.co.za';
  const acceptUrl = `${appUrl}/accept-invite?token=${token}`;

  // 5. Send our own email (Postmark-via-emailService).
  //    A delivery failure does NOT throw: sendEmail returns
  //    { success: false, error } from its "SMTP not configured" branch and from
  //    its own catch (emailService.ts). A try/catch alone therefore never fired
  //    on the failure this code exists for — the row was stamped email_sent_at
  //    and the caller was told emailSent: true for mail no SMTP server ever
  //    accepted. Branch on the returned result, and keep the catch for a
  //    genuine throw. Same shape as
  //    pages/api/accounting/company-invitations.ts.
  let emailError: string | null = null;
  try {
    const emailResult = await sendEmail({
      to: cleanEmail,
      subject: `You've been invited to ${company?.name ?? 'IsaFlow'}`,
      html: `<p>You've been invited to join <strong>${company?.name ?? 'IsaFlow'}</strong> on IsaFlow.</p>
             <p><a href="${acceptUrl}">Accept invitation</a></p>
             <p>This link expires in 7 days.</p>`,
      _log: { companyId, emailType: 'invite' },
    });
    if (!emailResult.success) emailError = emailResult.error ?? 'Unknown email error';
  } catch (err) {
    emailError = err instanceof Error ? err.message : String(err);
  }

  if (emailError !== null) {
    log.warn('invite email send failed', { inviteId, message: emailError }, 'Invitations');
    await markInvitationEmailFailed(inviteId, companyId, emailError);
    // 201, not 502: withAuth ROLLBACKs the request transaction on any status
    // >= 500, so the 502 this used to return discarded the invitation row, the
    // gotrue_user_id and the email_error it had just written — and then told the
    // caller to resend an invitation that no longer existed. Reporting the
    // failure in the body keeps the row and matches what
    // pages/api/accounting/company-invitations.ts already does.
    return res.status(201).json({ success: true, data: { id: inviteId, email: cleanEmail, role, expiresAt, emailSent: false, emailError } });
  }

  await markInvitationEmailSent(inviteId, companyId);
  return res.status(201).json({ success: true, data: { id: inviteId, email: cleanEmail, role, expiresAt, emailSent: true } });
};

const handler: NextApiHandler = async (req, res) => {
  if (req.method === 'GET') return listInvitations(req, res);
  if (req.method === 'POST') return createInvitation(req, res);
  return res.status(405).json({ success: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'GET or POST' } });
};

export default withAuth(withErrorHandler(withCsrf(handler)));
