/**
 * THROWAWAY spike code — never merge.
 *
 * The plan's per-finding seal (§2.5, "seal domain `audit-check-run-v1`"). The
 * repo's existing seal (auditSnapshotSeal.ts) seals one whole snapshot; the
 * check-run design seals each finding row's `protected_item` individually, so
 * this reproduces that shape using the SAME construction the repo already uses:
 * canonicalJson -> sha256 -> HMAC-SHA256 over {domain, keyId, canonicalHash}
 * with CONTROL_SNAPSHOT_SIGNING_KEY.
 *
 * Divergence from auditSnapshotSeal.ts: no zod body schema and no
 * cross-record normalisation (sortedUnique, population reconciliation) — those
 * are whole-snapshot invariants with no per-row analogue. Verification cost is
 * therefore a LOWER BOUND on what T2's reader will pay per row.
 */
import {createHash, createHmac, timingSafeEqual} from 'node:crypto';
import {canonicalJson} from '../../src/modules/accounting/services/controls/canonical';

export interface SealedCheckItem {version: 1; keyId: string; canonicalData: string; canonicalHash: string; authentication: string}

const sha = (b: string) => createHash('sha256').update(b).digest('hex');

function signingKey(): string {
  const key = process.env.CONTROL_SNAPSHOT_SIGNING_KEY;
  if (!key || key.length < 32) throw new Error('Independent snapshot signing key required');
  return key;
}
function signature(keyId: string, canonicalHash: string): string {
  return createHmac('sha256', signingKey())
    .update(canonicalJson({domain: 'isaflow:audit-check-run:v1', keyId, canonicalHash})).digest('hex');
}

export function sealCheckItem(input: unknown): SealedCheckItem {
  const canonicalData = canonicalJson(input), canonicalHash = sha(canonicalData);
  const keyId = process.env.CONTROL_SNAPSHOT_KEY_ID ?? 'current';
  return {version: 1, keyId, canonicalData, canonicalHash, authentication: signature(keyId, canonicalHash)};
}

export function verifyCheckItem(sealed: SealedCheckItem): unknown {
  if (sealed.version !== 1 || sealed.keyId !== (process.env.CONTROL_SNAPSHOT_KEY_ID ?? 'current')
    || typeof sealed.canonicalData !== 'string' || sha(sealed.canonicalData) !== sealed.canonicalHash) {
    throw new Error('Check finding authentication failed');
  }
  if (!timingSafeEqual(Buffer.from(signature(sealed.keyId, sealed.canonicalHash), 'hex'),
    Buffer.from(sealed.authentication, 'hex'))) throw new Error('Check finding authentication failed');
  return JSON.parse(sealed.canonicalData);
}

/** `finding_key` in §2.1: hex64 derived from the finding's identity. */
export const findingKey = (companyId: string, checkId: string, kind: string, entityId: string) =>
  sha(canonicalJson([companyId, checkId, kind, entityId]));
