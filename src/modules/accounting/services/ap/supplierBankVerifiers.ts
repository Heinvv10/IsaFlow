/**
 * WHO may verify a supplier's bank details (forensic-controls step 1;
 * decision 5, hardened by the review of PR #679). Pure policy over the
 * company roster; supplierBankVerification.ts records the verification and
 * migration 876's guard re-checks the floor and the sole-approver roster.
 *
 *  - The verifier role (supplierBankVerifierRole) is the strictest active
 *    supplier-payment rule's role, never below the admin FLOOR.
 *  - A person who did not set the current details needs that role — unless no
 *    such person holds it AND the details are wholly the raised-role
 *    holders' own (EVERY setter holds the raised role): then the floor is
 *    enough. Otherwise an owner-level payment rule plus a sole owner's own
 *    change would leave the details unverifiable for good. Any change by
 *    someone below the raised role — a redirect an owner merely touched
 *    afterwards, or an edit under an owner's account — keeps the raised
 *    requirement (fails closed).
 *  - A setter verifies only as R-035's sole approver: no OTHER active member
 *    reaches the floor. Judged on the floor, never on the raised role, so a
 *    setter cannot raise the role to make themselves the only one who
 *    qualifies. Recorded `self_verified` with the roster snapshot.
 *  - The verifier's own role and standing are read from the database
 *    (company_users and users, own rows), not taken from the caller.
 *  - The verifier also holds Suppliers Approve (#1661; checkPermission, the
 *    User Access permission every supplier approval asks): a super_admin or
 *    system member reaches the rank but holds no Approve, so may not verify.
 * The roster comes through approval_company_other_members (SECURITY DEFINER;
 * it answers only for the request's own user and company).
 */
import { sql } from '@/lib/neon';
import { isActiveUserAccount } from '@/lib/auth/userAccountStatus';
import { mayApprove } from '../core/approvePermission';
import { SUPPLIER_BANK_VERIFIER_FLOOR } from '../gl/approvalEnforcement';
import { actorRank, ID_MAY_NOT_DECIDE, idMayDecide, requiredRank } from '../gl/approvalRank';
import { isVerifyingSession, ownCompanyRole, SupplierBankVerificationError } from './supplierBankBaseline';
import { bankDetailsSetters } from './supplierPaymentAuthors';

type Member = { user_id: string; role: string; is_active: boolean | null; status: string | null; suspended_at: string | null };

/** The role a verifier who did NOT set the details needs, and the facts behind it. */
async function facts(companyId: string, supplierId: string, userId: string, ownRole: string, verifierRole: string) {
  const floor = SUPPLIER_BANK_VERIFIER_FLOOR;
  // Ids compared lowered on both sides (AAb, 1065: ids are TEXT in any case; breaker R1, a setter's case twin).
  const setters = (await bankDetailsSetters(companyId, supplierId)).map((id) => id.toLowerCase());
  const isSetter = (id: string) => setters.includes(id.toLowerCase());
  const others = ((await sql`
    SELECT m.user_id, m.role, m.is_active, m.status, m.suspended_at
    FROM approval_company_other_members(${companyId}::UUID, ${userId}::TEXT) m
  `) as Member[]).filter((m) => idMayDecide(String(m.user_id)) && isActiveUserAccount(m));
  const everyone = [...others.map((m) => ({ id: String(m.user_id), role: String(m.role) })), { id: userId, role: ownRole }];
  const holds = (role: string | undefined, level: string) => role !== undefined && actorRank(role) >= requiredRank(level);
  const nonSetterHoldsRole = everyone.some((m) => !isSetter(m.id) && holds(m.role, verifierRole));
  // Every setter holds the raised role (one who left the company holds nothing).
  const whollyRaisedRoles = setters.length > 0 && setters.every((id) => holds(everyone.find((m) => m.id.toLowerCase() === id)?.role, verifierRole));
  const atFloor = others.filter((m) => holds(String(m.role), floor));
  const required = requiredRank(verifierRole) > requiredRank(floor) && !nonSetterHoldsRole && whollyRaisedRoles ? floor : verifierRole;
  return {
    required,
    setter: isSetter(userId),
    othersAtFloor: atFloor.length,
    /** Some other active member who did not set the details holds the role a verifier needs. */
    someoneElseCan: others.some((m) => !isSetter(String(m.user_id)) && holds(String(m.role), required)),
  };
}

type Facts = Awaited<ReturnType<typeof facts>>;

/**
 * Throws SupplierBankVerificationError unless `userId` may verify the details
 * now; returns the roster snapshot when they may only as the sole approver
 * (a `self_verified` row), else null.
 */
export async function assertMayVerify(companyId: string, supplierId: string, userId: string, verifierRole: string)
  : Promise<{ roster: unknown } | null> {
  const ownRole = await ownCompanyRole(companyId, userId);
  if (ownRole === null) {
    throw new SupplierBankVerificationError('VERIFIER_ROLE_REQUIRED', 'You hold no active role in this company, so you cannot verify bank details.');
  }
  return judge(companyId, userId, ownRole, await facts(companyId, supplierId, userId, ownRole, verifierRole));
}

async function judge(companyId: string, userId: string, ownRole: string, f: Facts): Promise<{ roster: unknown } | null> {
  if (!idMayDecide(userId)) throw new SupplierBankVerificationError('VERIFIER_ROLE_REQUIRED', ID_MAY_NOT_DECIDE);
  if (actorRank(ownRole) < requiredRank(f.required)) {
    throw new SupplierBankVerificationError('VERIFIER_ROLE_REQUIRED',
      `Verifying these bank details needs the ${f.required} role or above — the role that approves supplier payments.`);
  }
  if (!(await mayApprove(companyId, userId, 'suppliers'))) {
    // Owners and admins always hold Approve: whoever has the rank and lacks it is in a role that cannot be granted it.
    throw new SupplierBankVerificationError('APPROVE_PERMISSION_REQUIRED',
      'You cannot verify these bank details: your role in this company does not carry "Approve" on Suppliers & AP, and it '
      + 'cannot be granted to it. An owner or admin who did not set them must verify them.');
  }
  if (!f.setter) return null;
  if (f.othersAtFloor > 0) {
    throw new SupplierBankVerificationError('SETTER_FORBIDDEN', f.someoneElseCan
      ? `You cannot verify these bank details: you set them. Another member with the ${f.required} role or above who did `
        + 'not set them must verify them.'
      : `You cannot verify these bank details: you set them, and no other member who did not set them holds the ${f.required} `
        + 'role or above, so nobody can verify them now. Add a member with that role who did not set them'
        + (requiredRank(f.required) > requiredRank(SUPPLIER_BANK_VERIFIER_FLOOR)
          ? ', or relax the supplier-payment rule that demands it.' : '.'));
  }
  const rows = (await sql`SELECT approval_roster_snapshot(${companyId}::UUID, ${userId}::TEXT) AS roster`) as { roster: unknown }[];
  return { roster: rows[0]?.roster ?? null };
}

/**
 * For the panel, from one roster read: the role a verifier who did not set the
 * details needs now, and whether this viewer may verify (own session, and
 * assertMayVerify would pass — a hint; the POST decides).
 */
export async function verifierView(companyId: string, supplierId: string, userId: string, verifierRole: string)
  : Promise<{ required: string; canVerify: boolean }> {
  const ownRole = await ownCompanyRole(companyId, userId);
  const f = await facts(companyId, supplierId, userId, ownRole ?? '', verifierRole);
  if (ownRole === null || !(await isVerifyingSession())) return { required: f.required, canVerify: false };
  try {
    await judge(companyId, userId, ownRole, f);
    return { required: f.required, canVerify: true };
  } catch (err) {
    if (err instanceof SupplierBankVerificationError) return { required: f.required, canVerify: false };
    throw err;
  }
}
