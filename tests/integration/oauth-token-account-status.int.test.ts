// tests/integration/oauth-token-account-status.int.test.ts
//
// App tokens go only to an account in good standing (users: is_active, status, suspended_at; userAccountStatus.ts).
// POST /api/oauth/token refuses a switched-off account's code exchange and refresh with invalid_grant and stores
// nothing: the code stays unused, the grant keeps its tokens. Switched on again, the same code and the same refresh
// token work. A status that cannot be read (a database error, a lock timeout, no row) is a 5xx, never invalid_grant,
// with nothing stored, and the next try works; two renewals at once by an active account end as before the read. POST /api/auth/personal-tokens refuses it too (withAuth), with no token row. Real routes on the
// production logins (s07b helpers), DB state read back on the superuser fixture. Only the unreadable cases hook the
// one status read on the migration_admin pool (onStatusRead); the rest is stubbed nowhere.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createHash, randomBytes } from 'crypto';
import type { PoolClient, QueryResult } from 'pg';
import patsRoute from '../../pages/api/auth/personal-tokens/index';
import registerRoute from '../../pages/api/oauth/register';
import consentRoute from '../../pages/api/oauth/consent';
import tokenRoute from '../../pages/api/oauth/token';
import { getAuthPool } from '@/lib/auth/authPool';
import { getDbPool } from '@/lib/neon';
import { migrationAdminPool } from '@/lib/auth/migrationAdminPool';
import { oauthIssuer } from '@/lib/auth/oauthResource';
import { callRoute } from './s07-users-privilege-columns.helpers';
import { fixture, newIds, setup, teardown } from './s07b-app-pool-login-role.helpers';
import { callPublic, clearRateLimits, sha256 } from './s07c-credential-paths.helpers';

const ids = newIds();
const { me, company } = ids;
const appIds: string[] = [];
const LOOPBACK = 'http://127.0.0.1:7778/callback';
const resource = () => `${oauthIssuer()}/api/mcp`;

beforeAll(async () => {
  await setup(ids);
  vi.stubEnv('MCP_DCR_ENABLED', 'true');
}, 60000);
afterAll(async () => {
  await fixture.query('DELETE FROM oauth_apps WHERE id = ANY($1::uuid[])', [appIds]);
  await teardown(ids, [getAuthPool(), getDbPool(), migrationAdminPool()]);
});
beforeEach(() => clearRateLimits());

const SWITCHED_OFF = [
  ['is_active = false', 'UPDATE users SET is_active = false WHERE id = $1'],
  ["status 'suspended'", "UPDATE users SET status = 'suspended' WHERE id = $1"],
  ['suspended_at set', 'UPDATE users SET suspended_at = now() WHERE id = $1'],
] as const;
const switchOn = () => fixture.query(`UPDATE users SET is_active = true, status = 'active', suspended_at = NULL WHERE id = $1`, [me]);

async function publicClient(): Promise<{ clientId: string; appId: string }> {
  const r = await callPublic(registerRoute, { body: { client_name: `standing client ${appIds.length}`, redirect_uris: [LOOPBACK] } });
  expect(r.status).toBe(201);
  const clientId = (r.body as { client_id: string }).client_id;
  const appId = (await fixture.query('SELECT id FROM oauth_apps WHERE client_id = $1', [clientId])).rows[0].id as string;
  appIds.push(appId);
  return { clientId, appId };
}
/** Consent as `me` (in good standing at this point); returns the code and its verifier. */
async function consent(clientId: string): Promise<{ code: string; verifier: string }> {
  const verifier = randomBytes(32).toString('base64url');
  const r = await callRoute(consentRoute, { sub: me, method: 'POST', companyId: company, body: {
    clientId, redirectUri: LOOPBACK, state: 'standing', codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
    codeChallengeMethod: 'S256', scopes: ['read:reports', 'offline_access'], resource: resource() } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { code: new URL((r.body as { data: { redirectTo: string } }).data.redirectTo).searchParams.get('code')!, verifier };
}
const token = (body: Record<string, string>) => callPublic(tokenRoute, { body: { ...body, resource: resource() } });
const grant = async (appId: string) => (await fixture.query(
  'SELECT access_token_hash, refresh_token_hash, previous_refresh_token_hash, revoked_at FROM oauth_authorisations WHERE oauth_app_id = $1 AND user_id = $2',
  [appId, me])).rows;
const codeUsed = async (code: string) =>
  (await fixture.query('SELECT used_at FROM oauth_authorisation_codes WHERE code_hash = $1', [sha256(code)])).rows[0].used_at;

describe('POST /api/oauth/token for a switched-off account', () => {
  it.each(SWITCHED_OFF)('%s: the code exchange is refused, nothing stored; switched on, the same code works', async (_s, off) => {
    const { clientId, appId } = await publicClient();
    const { code, verifier } = await consent(clientId);
    await fixture.query(off, [me]);
    const exchange = { grant_type: 'authorization_code', code, redirect_uri: LOOPBACK, code_verifier: verifier, client_id: clientId };
    try {
      const refused = await token(exchange);
      expect(refused).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
      expect(await codeUsed(code)).toBeNull();
      expect(await grant(appId)).toEqual([]);
    } finally { await switchOn(); }
    const ok = await token(exchange);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await codeUsed(code)).toBeInstanceOf(Date);
    expect(await grant(appId)).toHaveLength(1);
  });

  it.each(SWITCHED_OFF)('%s: the refresh is refused, the grant unchanged; switched on, the same refresh token works', async (_s, off) => {
    const { clientId, appId } = await publicClient();
    const { code, verifier } = await consent(clientId);
    const first = await token({ grant_type: 'authorization_code', code, redirect_uri: LOOPBACK, code_verifier: verifier, client_id: clientId });
    expect(first.status).toBe(200);
    const { refresh_token: refreshToken } = first.body as { refresh_token: string };
    const before = await grant(appId);
    await fixture.query(off, [me]);
    try {
      const refused = await token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
      expect(refused).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
      expect(await grant(appId)).toEqual(before);
    } finally { await switchOn(); }
    const ok = await token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await grant(appId))[0]).toMatchObject({ previous_refresh_token_hash: sha256(refreshToken), revoked_at: null });
  });
});

type Run = (text: string, values?: unknown[]) => Promise<QueryResult>;
let hook: ReturnType<typeof vi.spyOn> | null = null;
afterEach(() => { hook?.mockRestore(); hook = null; });
/** Answer the grantee status read on a migration_admin pool client (once) with `answer`; all else runs as usual. */
function onStatusRead(answer: (run: Run, text: string, values?: unknown[]) => Promise<unknown>): void {
  const pool = migrationAdminPool();
  const connect = pool.connect.bind(pool) as (cb?: unknown) => Promise<PoolClient>;
  let armed = true;
  hook = vi.spyOn(pool, 'connect').mockImplementation(((cb?: unknown) => {
    if (typeof cb === 'function') return connect(cb); // pool.query's own checkout: untouched
    return connect().then((client) => {
      const { query, release } = client;
      const run: Run = (text, values) => query.call(client, text, values) as unknown as Promise<QueryResult>;
      client.query = ((text: unknown, values?: unknown[]) => {
        if (armed && typeof text === 'string' && text.includes('FROM public.users WHERE id = $1')) {
          armed = false;
          return answer(run, text, values);
        }
        return query.call(client, text as string, values);
      }) as typeof client.query;
      client.release = ((err?: boolean | Error) => {
        client.query = query;
        client.release = release;
        return release.call(client, err);
      }) as typeof client.release;
      return client;
    });
  }) as never);
}
/** A real lock timeout: an ACCESS EXCLUSIVE lock on users held across the read, the client's lock_timeout tightened. */
const lockTimeout = async (run: Run, text: string, values?: unknown[]) => {
  const locker = await fixture.connect();
  try {
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE public.users IN ACCESS EXCLUSIVE MODE');
    await run(`SET LOCAL lock_timeout = '300ms'`);
    return await run(text, values);
  } finally {
    await locker.query('ROLLBACK');
    locker.release();
  }
};
const UNREADABLE = [
  ['a database error', 500, (run: Run) => run('SELECT 1 / 0')],
  ['a lock timeout', 503, lockTimeout],
  ['no row', 500, async () => ({ rows: [], rowCount: 0 })],
] as const;

describe('POST /api/oauth/token when the account status cannot be read', () => {
  it.each(UNREADABLE)('%s: the code exchange is a %d, nothing stored; the next try works', async (_c, status, answer) => {
    const { clientId, appId } = await publicClient();
    const { code, verifier } = await consent(clientId);
    const exchange = { grant_type: 'authorization_code', code, redirect_uri: LOOPBACK, code_verifier: verifier, client_id: clientId };
    onStatusRead(answer);
    const failed = await token(exchange);
    expect(failed.status, JSON.stringify(failed.body)).toBe(status);
    expect(failed.body).not.toMatchObject({ error: 'invalid_grant' });
    expect(await codeUsed(code)).toBeNull();
    expect(await grant(appId)).toEqual([]);
    hook?.mockRestore();
    const ok = await token(exchange);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await grant(appId)).toHaveLength(1);
  });

  it.each(UNREADABLE)('%s: the refresh is a %d, the grant unchanged; the same refresh token works next', async (_c, status, answer) => {
    const { clientId, appId } = await publicClient();
    const { code, verifier } = await consent(clientId);
    const first = await token({ grant_type: 'authorization_code', code, redirect_uri: LOOPBACK, code_verifier: verifier, client_id: clientId });
    expect(first.status).toBe(200);
    const { refresh_token: refreshToken } = first.body as { refresh_token: string };
    const before = await grant(appId);
    onStatusRead(answer);
    const failed = await token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
    expect(failed.status, JSON.stringify(failed.body)).toBe(status);
    expect(failed.body).not.toMatchObject({ error: 'invalid_grant' });
    expect(await grant(appId)).toEqual(before);
    hook?.mockRestore();
    const ok = await token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await grant(appId))[0]).toMatchObject({ previous_refresh_token_hash: sha256(refreshToken), revoked_at: null });
  });
});

describe('two renewals at once with one refresh token, account active', () => {
  // As before the status read: one rotates, the other presents a rotated-out token, which revokes the grant.
  it('one 200, one invalid_grant, the grant revoked', async () => {
    const { clientId, appId } = await publicClient();
    const { code, verifier } = await consent(clientId);
    const first = await token({ grant_type: 'authorization_code', code, redirect_uri: LOOPBACK, code_verifier: verifier, client_id: clientId });
    const { refresh_token: refreshToken } = first.body as { refresh_token: string };
    const renew = () => token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
    const both = await Promise.all([renew(), renew()]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(both.find((r) => r.status === 400)!.body).toMatchObject({ error: 'invalid_grant' });
    expect((await grant(appId))[0]!.revoked_at).toBeInstanceOf(Date);
  });
});

describe('POST /api/auth/personal-tokens for a switched-off account', () => {
  it('403 ACCOUNT_SUSPENDED, no token row', async () => {
    await fixture.query(SWITCHED_OFF[0][1], [me]);
    try {
      const r = await callRoute(patsRoute, { sub: me, method: 'POST', companyId: company,
        body: { name: 'standing pat', scopes: ['read:reports'], expiresInDays: 7 } });
      expect(r.status).toBe(403);
      expect((r.body as { error?: { code?: string } }).error?.code).toBe('ACCOUNT_SUSPENDED');
      const rows = await fixture.query("SELECT 1 FROM personal_access_tokens WHERE user_id = $1 AND name = 'standing pat'", [me]);
      expect(rows.rows).toEqual([]);
    } finally { await switchOn(); }
  });
});
