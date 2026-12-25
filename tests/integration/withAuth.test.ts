// tests/integration/withAuth.test.ts
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { SignJWT } from 'jose';
import type { NextApiResponse } from 'next';
import { Pool } from 'pg';
import { withAuth } from '@/lib/auth/withAuth';
import { sql } from '@/lib/neon';

const JWT_SECRET = process.env.JWT_SECRET;
const DATABASE_URL = process.env.DATABASE_URL;
if (!JWT_SECRET || !DATABASE_URL) throw new Error('JWT_SECRET + DATABASE_URL required');

/** UUID-shaped: an admin membership of any other id left behind stops migration 1065 on that database. */
const USER = '00000000-0000-4000-8000-000000000cc1';
const seedPool = new Pool({ connectionString: DATABASE_URL, max: 2 });

async function seed() {
  // Create a throwaway company + user + membership. Idempotent.
  await seedPool.query(`
    INSERT INTO companies (id, name, is_active)
    VALUES ('00000000-0000-0000-0000-000000000cc1', 'Phase2 WA Test Co', true)
    ON CONFLICT (id) DO NOTHING
  `);
  await seedPool.query(`
    INSERT INTO users (id, email, role, is_active)
    VALUES ('${USER}', 'wa-uuid@phase2.test', 'admin', true)
    ON CONFLICT (id) DO NOTHING
  `);
  await seedPool.query(`
    INSERT INTO company_users (company_id, user_id, role)
    VALUES ('00000000-0000-0000-0000-000000000cc1', '${USER}', 'admin')
    ON CONFLICT DO NOTHING
  `);
}

async function makeToken(sub: string) {
  // aal2: a completed session, so verifyToken settles it from the signature
  // alone. An AAL1 token makes it ask GoTrue for the user's factors, which
  // this suite has nothing to do with (and the CI gate runs no GoTrue).
  return new SignJWT({ sub, aud: 'authenticated', role: 'authenticated', aal: 'aal2' })
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(JWT_SECRET));
}

function mkReq(token: string, companyId: string) {
  return {
    headers: { cookie: `sb-access-token=${token}; active_company_id=${companyId}` },
    url: '/api/test',
  } as any;
}

function mkRes() {
  const state = { status: 200, body: undefined as unknown, finished: false, headersSent: false };
  const headers: Record<string, unknown> = {};
  // Mirrors Next's api-resolver: json/send funnel through end, and headersSent
  // only flips once end actually flushes — so withAuth's deferred-flush patch
  // (which rebinds res.end) is exercised faithfully.
  const res: Record<string, unknown> = {
    get statusCode() { return state.status; },
    set statusCode(c: number) { state.status = c; },
    get headersSent() { return state.headersSent; },
    get finished() { return state.finished; },
    status(c: number) { state.status = c; return res; },
    json(v: unknown) { state.body = v; return (res.send as (b: unknown) => unknown)(JSON.stringify(v)); },
    send(v: unknown) { state.body = v; return (res.end as (b?: unknown) => unknown)(v); },
    end(v?: unknown) {
      if (state.finished) return res;
      state.finished = true;
      state.headersSent = true;
      if (v !== undefined) state.body = v;
      return res;
    },
    setHeader(k: string, v: unknown) { headers[k.toLowerCase()] = v; },
    getHeader(k: string) { return headers[k.toLowerCase()]; },
    removeHeader(k: string) { delete headers[k.toLowerCase()]; },
  };
  return { res: res as unknown as NextApiResponse, get status() { return state.status; }, get body() { return state.body; } };
}

beforeAll(async () => { await seed(); });
afterAll(async () => {
  await seedPool.query('DELETE FROM company_users WHERE user_id = $1', [USER]);
  await seedPool.query('DELETE FROM users WHERE id = $1', [USER]);
  await seedPool.end();
});

describe('withAuth — integration', () => {
  it('403s when cookie references a company the user is not a member of', async () => {
    const tok = await makeToken(USER);
    const r = mkRes();
    await withAuth(async () => { throw new Error('should not run'); })(
      mkReq(tok, '00000000-0000-0000-0000-000000000dead'),
      r.res
    );
    expect(r.status).toBe(403);
  });

  it('attaches user + companyId + runs handler inside tx with GUCs set', async () => {
    const tok = await makeToken(USER);
    const r = mkRes();
    let seen: { userId: string; companyId: string; cidGuc: string } | null = null;
    await withAuth(async (req: any, res: any) => {
      const rows = await sql<{ v: string }>`SELECT current_setting('app.current_company_id', true) AS v`;
      seen = { userId: req.user.id, companyId: req.companyId, cidGuc: rows[0]!.v };
      res.status(200).json({ ok: true });
    })(mkReq(tok, '00000000-0000-0000-0000-000000000cc1'), r.res);
    expect(r.status).toBe(200);
    expect(seen).not.toBeNull();
    expect(seen!.userId).toBe(USER);
    expect(seen!.companyId).toBe('00000000-0000-0000-0000-000000000cc1');
    expect(seen!.cidGuc).toBe('00000000-0000-0000-0000-000000000cc1');
  });
});
