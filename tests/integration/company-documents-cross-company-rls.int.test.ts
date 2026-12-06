/**
 * POST /api/accounting/company-documents for a company that is not the ACTIVE one.
 *
 * Bugsink 81c20b60: 'new row violates row-level security policy for table "company_documents"'.
 * The handler admits any company the caller is a writing member of, but the table's WITH CHECK is
 * `company_id = app.current_company_id()` and withAuth sets that GUC from the active-company
 * cookie, so a member uploading for their other company got a 500. Real withAuth; disposable
 * schema fixture only.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import documentsRoute from '../../pages/api/accounting/company-documents';
import { assertDisposable, request, response } from './mfa-impersonation-postgres.helpers';
import { PDF, dropSetupUsers, newSetupUser, type SetupUser } from './helpers/onboardingSetupFixture';

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const users: SetupUser[] = [];
const extraCompanies: string[] = [];
afterAll(async () => {
  try {
    await dropSetupUsers(pool, users);
    for (const id of extraCompanies) await pool.query('DELETE FROM companies WHERE id = $1', [id]);
  } finally { await pool.end(); }
}, 60000);

async function company(): Promise<string> {
  const id = crypto.randomUUID();
  await pool.query('INSERT INTO companies (id, name) VALUES ($1, $2)', [id, `DOCRLS ${id}`]);
  extraCompanies.push(id);
  return id;
}

/** POST as `u` whose active-company cookie is `active`, uploading for `bodyCompanyId`. */
async function upload(u: SetupUser, active: string, bodyCompanyId: string) {
  const req = request({ 'sb-access-token': u.token, active_company_id: active }, 'POST') as unknown as
    { body: unknown; url: string; query: unknown };
  req.body = {
    companyId: bodyCompanyId, documentType: 'ck_certificate', documentName: 'ck.pdf',
    fileData: PDF, mimeType: 'application/pdf', fileSize: 2048,
  };
  req.url = '/api/accounting/company-documents';
  req.query = {};
  const out = response();
  await (documentsRoute as unknown as (a: never, b: never) => Promise<unknown>)(req as never, out.res as never);
  return { status: out.state.statusCode, body: (out.state.body ?? {}) as { data?: { id?: string }; error?: { message?: string } } };
}
const count = async (companyId: string) =>
  (await pool.query('SELECT COUNT(*)::int AS n FROM company_documents WHERE company_id = $1', [companyId])).rows[0].n as number;

describe('company-documents POST under the active-company RLS scope', () => {
  it("stores a document for the member's other company, not the active one", async () => {
    const u = await newSetupUser(pool); users.push(u);
    const other = await company();
    await pool.query(`INSERT INTO company_users (company_id, user_id, role, is_default) VALUES ($1, $2, 'owner', false)`, [other, u.userId]);

    const out = await upload(u, u.homeCompanyId, other);
    expect(out.status, JSON.stringify(out.body)).toBe(201);
    expect(await count(other)).toBe(1);
    expect(await count(u.homeCompanyId)).toBe(0);
  });

  it('still stores for the active company itself', async () => {
    const u = await newSetupUser(pool); users.push(u);
    const out = await upload(u, u.homeCompanyId, u.homeCompanyId);
    expect(out.status, JSON.stringify(out.body)).toBe(201);
    expect(await count(u.homeCompanyId)).toBe(1);
  });

  it('refuses a company the caller does not belong to, and stores nothing', async () => {
    const u = await newSetupUser(pool); users.push(u);
    const stranger = await company();
    const out = await upload(u, u.homeCompanyId, stranger);
    expect(out.status, JSON.stringify(out.body)).toBe(403);
    expect(await count(stranger)).toBe(0);
  });
});
