// The golden suite's REAL global setup (tests/e2e/golden-paths/_global-setup.ts) with Playwright's request context replaced by a
// scripted app: what it throws when the session is refused (the 2026-11-18 incident) and when the verify login is in the wrong
// company. Only failure paths: a passing setup writes its storage-state file under the repo, and these tests write nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FullConfig } from '@playwright/test';

type Answer = { status: number; body: unknown };
const script = vi.hoisted(() => ({ answer: (_path: string): { status: number; body: unknown } => ({ status: 404, body: null }), asked: [] as string[] }));

vi.mock('@playwright/test', () => ({
  request: {
    newContext: async () => ({
      post: async () => ({ status: () => 200, text: async () => '{}' }),
      get: async (path: string) => {
        script.asked.push(path);
        const a = script.answer(path);
        return { status: () => a.status, json: async () => a.body, text: async () => JSON.stringify(a.body) };
      },
      storageState: async () => ({ cookies: [] }),
      dispose: async () => undefined,
    }),
  },
}));

const { default: globalSetup } = await import('../../e2e/golden-paths/_global-setup');
const config = (baseURL: string) => ({ projects: [{ use: { baseURL } }] }) as unknown as FullConfig;
const KEYS = ['E2E_ADMIN_EMAIL', 'E2E_ADMIN_PASSWORD', 'E2E_APPROVER_EMAIL', 'E2E_APPROVER_PASSWORD', 'GOLDEN_SLOT_NUMBER', 'GOLDEN_COMPANY_ID', 'GOLDEN_USER_EMAIL', 'GOLDEN_USER_PASSWORD'];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.E2E_ADMIN_EMAIL = 'deploy-verify@isaflow.co.za';
  // The guard judges every database URL in the env: none may leak in from the shell (the unit run sets a dummy one).
  for (const k of Object.keys(process.env)) if (k.includes('DATABASE_URL') || k === 'GOLDEN_HOSTED_DB_URL') vi.stubEnv(k, '');
  // A deploy run of colour 3111, the only kind that may name a production address.
  vi.stubEnv('GOLDEN_SKIP_A11Y', '1');
  vi.stubEnv('GOLDEN_POST_DEPLOY', '1');
  vi.stubEnv('GOLDEN_DEPLOY_PORT', '3111');
  vi.stubEnv('GOLDEN_DEPLOY_RUN', 'deploy:test');
  process.env[KEYS[1]!] = 'x'.repeat(12); // E2E_ADMIN_PASSWORD: the scripted app never reads it
  script.asked = [];
});
/** The server's answer to the database question. @returns the addresses asked. */
function serverSays(testDatabase: boolean): string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => { asked.push(url); return new Response(JSON.stringify({ testDatabase })); });
  return asked;
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe('golden global setup', () => {
  it.each(['http://localhost:3101', 'http://localhost:3111', 'http://localhost:3112', 'https://app.isaflow.co.za'])(
    'outside the post-deploy run it refuses %s before any request', async (baseURL) => {
      vi.stubEnv('GOLDEN_SKIP_A11Y', '');
      const asked = serverSays(true);
      await expect(globalSetup(config(baseURL))).rejects.toThrow(/base URL (names|has protocol)/);
      expect([...script.asked, ...asked]).toEqual([]);
    });

  it('outside the post-deploy run it refuses a dev server while the env holds the production database', async () => {
    vi.stubEnv('GOLDEN_SKIP_A11Y', '');
    vi.stubEnv('DATABASE_URL', 'postgresql://probe@100.96.203.105:7772/isaflow');
    const asked = serverSays(true);
    await expect(globalSetup(config('http://localhost:3200'))).rejects.toThrow(/neither dev nor a CI database/);
    expect([...script.asked, ...asked]).toEqual([]);
  });

  it('outside the post-deploy run it judges every project, not the first alone', async () => {
    vi.stubEnv('GOLDEN_SKIP_A11Y', '');
    serverSays(true);
    const two = { projects: [{ use: { baseURL: 'http://localhost:3200' } }, { use: { baseURL: 'http://localhost:3111' } }] } as unknown as FullConfig;
    await expect(globalSetup(two)).rejects.toThrow(/production port/);
    expect(script.asked).toEqual([]);
  });

  it('outside the post-deploy run it refuses a dev server that is not on a test database, before any login', async () => {
    vi.stubEnv('GOLDEN_SKIP_A11Y', '');
    const asked = serverSays(false);
    await expect(globalSetup(config('http://localhost:3458'))).rejects.toThrow(/does not report a dev or CI database/);
    expect(asked).toEqual(['http://localhost:3458/api/health/test-database']);
    expect(script.asked).toEqual([]);
  });

  it.each(['http://localhost:3101', 'http://localhost:3111', 'http://localhost:3112', 'https://app.isaflow.co.za'])(
    'with only GOLDEN_SKIP_A11Y=1 set by hand it refuses %s before any request', async (baseURL) => {
      vi.stubEnv('GOLDEN_POST_DEPLOY', '');
      vi.stubEnv('GOLDEN_DEPLOY_PORT', '');
      vi.stubEnv('GOLDEN_DEPLOY_RUN', '');
      const asked = serverSays(true);
      await expect(globalSetup(config(baseURL))).rejects.toThrow(/base URL (names|has protocol)/);
      expect([...script.asked, ...asked]).toEqual([]);
    });

  it('with only GOLDEN_SKIP_A11Y=1 a dev server is still asked for its database', async () => {
    for (const k of ['GOLDEN_POST_DEPLOY', 'GOLDEN_DEPLOY_PORT', 'GOLDEN_DEPLOY_RUN']) vi.stubEnv(k, '');
    const asked = serverSays(false);
    await expect(globalSetup(config('http://localhost:3458'))).rejects.toThrow(/does not report a dev or CI database/);
    expect(asked).toEqual(['http://localhost:3458/api/health/test-database']);
    expect(script.asked).toEqual([]);
  });

  it.each([
    ['the other colour', 'http://localhost:3112'],
    ['nginx', 'http://localhost:3101'],
    ['an IP', 'http://127.0.0.1:3111'],
    ['the public host', 'https://app.isaflow.co.za'],
    ['a dev port', 'http://localhost:3200'],
    ['a path', 'http://localhost:3111/'],
  ])('a deploy run of colour 3111 refuses %s before any login', async (_name, baseURL) => {
    const asked = serverSays(true);
    await expect(globalSetup(config(baseURL))).rejects.toThrow(/the colour under deploy/);
    expect([...script.asked, ...asked]).toEqual([]);
  });

  it('a deploy run judges every project, not the first alone', async () => {
    const two = { projects: [{ use: { baseURL: 'http://localhost:3111' } }, { use: { baseURL: 'http://localhost:3112' } }] } as unknown as FullConfig;
    await expect(globalSetup(two)).rejects.toThrow(/the colour under deploy/);
    expect(script.asked).toEqual([]);
  });

  it('a deploy run whose colour port is not a colour is refused', async () => {
    vi.stubEnv('GOLDEN_DEPLOY_PORT', '3101');
    await expect(globalSetup(config('http://localhost:3101'))).rejects.toThrow(/not a colour port/);
    expect(script.asked).toEqual([]);
  });

  it('the post-deploy run asks no server for its database', async () => {
    const asked = serverSays(false);
    script.answer = (): Answer => ({ status: 401, body: null });
    await expect(globalSetup(config('http://localhost:3111'))).rejects.toThrow(/answered 401/);
    expect(asked).toEqual([]);
  });

  it('THE INCIDENT: login 200, then every GET 401 at http://127.0.0.1:3200 fails as a refused session pointing at localhost, not as missing accounts', async () => {
    // A deploy run now refuses an IP before any login (above), so the hint is reached through a dev server named by IP.
    for (const k of ['GOLDEN_SKIP_A11Y', 'GOLDEN_POST_DEPLOY', 'GOLDEN_DEPLOY_PORT', 'GOLDEN_DEPLOY_RUN']) vi.stubEnv(k, '');
    serverSays(true);
    script.answer = (): Answer => ({ status: 401, body: { success: false, error: { code: 'UNAUTHORIZED' } } });
    const err = await globalSetup(config('http://127.0.0.1:3200')).then(() => null, (e: Error) => e);
    expect(err?.message).toContain('answered 401');
    expect(err?.message).toContain('http://localhost:3200');
    expect(err?.message).not.toMatch(/system account/);
  });

  it('a verify login in the wrong company is reported as that, before the chart is read', async () => {
    script.answer = (p): Answer => (p.includes('user-companies')
      ? { status: 200, body: { data: { activeCompanyId: 'c2', items: [{ companyId: 'c1', companyName: 'Deploy Verification', isDemo: true }, { companyId: 'c2', companyName: '0GP Golden Migration Sandbox', isDemo: true }] } } }
      : { status: 200, body: { data: [] } });
    await expect(globalSetup(config('http://localhost:3111'))).rejects.toThrow(/not in the Deploy Verification company: the active company is "0GP Golden Migration Sandbox"/);
    expect(script.asked.filter((p) => p.includes('chart-of-accounts'))).toEqual([]);
  });

  it('a session that works in a company without the system accounts still fails on the accounts (Demo login)', async () => {
    process.env.E2E_ADMIN_EMAIL = 'admin@isaflow.co.za';
    script.answer = (p): Answer => (p.includes('user-companies') ? { status: 200, body: { data: { activeCompanyId: 'd', items: [] } } } : { status: 200, body: { data: [] } });
    await expect(globalSetup(config('http://localhost:3111'))).rejects.toThrow(/company has no system account for \[receivable, default_revenue, vat_output, payable, vat_input, default_expense\]/);
  });

  describe('approver failure message', () => {
    const home = { companyId: 'c1', companyName: 'Deploy Verification', isDemo: true };
    const sandbox = { companyId: 'c2', companyName: '0GP Golden Migration Sandbox', isDemo: true };
    /** The verify login passes; the approver's (the second user-companies read) is answered by `approver`. */
    const withApprover = (approver: Answer) => {
      process.env.E2E_APPROVER_EMAIL = 'approver@isaflow.co.za';
      process.env.E2E_APPROVER_PASSWORD = 'y'.repeat(12);
      let reads = 0;
      script.answer = (p): Answer => {
        if (p.includes('user-companies')) return ++reads === 1 ? { status: 200, body: { data: { activeCompanyId: 'c1', items: [home] } } } : approver;
        if (p.includes('chart-of-accounts')) return { status: 200, body: { data: [{ id: 'a', isSystemAccount: true }] } };
        return { status: 404, body: null };
      };
    };

    it('a problem with no full stop is closed before "No spec runs", and joined problems never run together', async () => {
      withApprover({ status: 200, body: { data: { items: [home, sandbox] } } });
      const err = await globalSetup(config('http://localhost:3111')).then(() => null, (e: Error) => e);
      expect(err?.message).toBe('golden-paths: the approver login\'s companies are ["Deploy Verification", "0GP Golden Migration Sandbox"]; they must be exactly '
        + '["Deploy Verification"] (is_demo). No spec runs: re-run scripts/deploy/provision-verify-company.sh or fix the approver\'s memberships.');
    });

    it('a problem that already ends in a full stop gets no second one', async () => {
      withApprover({ status: 403, body: null });
      const err = await globalSetup(config('http://localhost:3111')).then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/the app refused the session\. No spec runs: re-run /);
      expect(err?.message).not.toMatch(/\.\./);
    });
  });
});
