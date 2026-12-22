/** What /api/health/test-database answers: the e2e guard writes only where it says yes. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { isTestDatabaseServer, usesOnlyDatabase } from '@/lib/observability/testDatabase';

const db = vi.hoisted(() => ({ name: 'isaflow_dev' as unknown, fails: false, found: false, asked: [] as unknown[][] }));
vi.mock('@/lib/neon', () => ({
  sql: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (db.fails) throw new Error('down');
    if (strings.join('?').includes('pg_db_role_setting')) { db.asked.push(values); return [{ found: db.found }]; }
    return [{ name: db.name }];
  },
}));

const { default: handler } = await import('../../../pages/api/health/test-database');

const url = (database: string, query = ''): string => `postgresql://probe@127.0.0.1:5999/${database}${query}`;

afterEach(() => { vi.unstubAllEnvs(); db.name = 'isaflow_dev'; db.fails = false; db.found = false; db.asked = []; });
const STACK = 'http://100.96.203.105:7791';
const SHARED = 'http://100.96.203.105:7770';

describe('isTestDatabaseServer', () => {
  it.each(['isaflow_dev', 'isaflow_golden'])('yes on %s, with every database URL a test one and empty ones ignored', (name) => {
    expect(isTestDatabaseServer(name, { DATABASE_URL: url(name, '?sslmode=disable'), APP_DATABASE_URL: '', PATH: '/bin' })).toBe(true);
  });

  it.each(['isaflow', 'postgres', 'isaflow_dev2', '', undefined, 1])('no when connected to %s', (name) => {
    expect(isTestDatabaseServer(name, {})).toBe(false);
  });

  it.each([
    ['DATABASE_URL', url('isaflow')], ['PLATFORM_ADMIN_DATABASE_URL', url('isaflow')], ['MIGRATION_ADMIN_DATABASE_URL', 'not a url'],
    ['SERVICE_DATABASE_URL', url('isaflow_dev', '?dbname=isaflow')], ['APP_DATABASE_URL', url('isaflow_dev', '?host=elsewhere')],
    ['APP_DATABASE_URL', url('isaflow_dev', '?database=isaflow')], ['APP_DATABASE_URL', url('isaflow_dev', '?service=prod')],
    ['APP_DATABASE_URL', url('isaflow_dev', '?options=-c%20search_path%3Dx')],
  ])('no when %s holds %s, whatever the connected database', (key, value) => {
    expect(isTestDatabaseServer('isaflow_dev', { DATABASE_URL: url('isaflow_dev'), [key]: value })).toBe(false);
  });
});

describe('the auth and storage services', () => {
  const dev = { DATABASE_URL: url('isaflow_dev') };

  it('GOTRUE_URL may not be production\'s shared GoTrue, whatever the database', () => {
    expect(isTestDatabaseServer('isaflow_dev', { ...dev, GOTRUE_URL: `${SHARED}/auth/v1` })).toBe(false);
    expect(isTestDatabaseServer('isaflow_dev', { ...dev, GOTRUE_URL: `${STACK}/auth/v1` })).toBe(true);
  });

  it.each(['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL'])('%s (storage) may not be production\'s shared stack either', (key) => {
    expect(isTestDatabaseServer('isaflow_dev', { ...dev, [key]: SHARED })).toBe(false);
    expect(isTestDatabaseServer('isaflow_dev', { ...dev, [key]: `${SHARED}/storage/v1` })).toBe(false);
  });

  it.each(['GOTRUE_URL', 'SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL'])('%s may be the dev stack, with a path, or unset', (key) => {
    expect(isTestDatabaseServer('isaflow_dev', { ...dev, [key]: `${STACK}/auth/v1` })).toBe(true);
    expect(isTestDatabaseServer('isaflow_dev', { ...dev, [key]: '' })).toBe(true);
  });

  it.each(['GOTRUE_URL', 'SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL'])('%s may not be another environment\'s service', (key) => {
    for (const value of ['http://100.96.203.105:7780', 'http://100.96.203.105:7771', 'http://100.96.203.105:7792', 'http://100.96.203.105:8300', 'http://100.96.203.104:7770',
      'https://auth.isaflow.co.za/auth/v1', 'https://100.96.203.105:7770', 'http://u:p@100.96.203.105:7770', 'http://localhost:7770', 'http://localhost:7791', 'not a url']) {
      expect(isTestDatabaseServer('isaflow_dev', { ...dev, [key]: value }), value).toBe(false);
    }
  });

  it.each(['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL'])('%s (storage) may be the dev stack, with or without its storage path', (key) => {
    expect(isTestDatabaseServer('isaflow_dev', { ...dev, [key]: STACK })).toBe(true);
    expect(isTestDatabaseServer('isaflow_dev', { ...dev, [key]: `${STACK}/storage/v1` })).toBe(true);
  });

  it.each(['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL'])('%s on loopback passes on the CI database only, and never on a stack port', (key) => {
    const ci = { DATABASE_URL: url('isaflow_golden') };
    expect(isTestDatabaseServer('isaflow_golden', { ...ci, [key]: 'http://127.0.0.1:41998' })).toBe(true);
    expect(isTestDatabaseServer('isaflow_dev', { ...dev, [key]: 'http://127.0.0.1:41998' })).toBe(false);
    for (const port of [7770, 7771, 7776, 7791, 7792]) expect(isTestDatabaseServer('isaflow_golden', { ...ci, [key]: `http://localhost:${port}` }), String(port)).toBe(false);
  });

  it('GOTRUE_PROXY_ORIGIN is checked like GOTRUE_URL, and loopback never reaches the shared stack\'s port', () => {
    expect(isTestDatabaseServer('isaflow_dev', { ...dev, GOTRUE_PROXY_ORIGIN: SHARED })).toBe(false);
    expect(isTestDatabaseServer('isaflow_dev', { ...dev, GOTRUE_PROXY_ORIGIN: STACK })).toBe(true);
    const ci = { DATABASE_URL: url('isaflow_golden') };
    expect(isTestDatabaseServer('isaflow_golden', { ...ci, GOTRUE_URL: 'http://localhost:7770/auth/v1' })).toBe(false);
    expect(isTestDatabaseServer('isaflow_golden', { ...ci, GOTRUE_PROXY_ORIGIN: 'http://127.0.0.1:7770' })).toBe(false);
  });

  it('a loopback service passes only on the CI database', () => {
    const loop = { DATABASE_URL: url('isaflow_golden'), GOTRUE_URL: 'http://127.0.0.1:41999/auth/v1', SUPABASE_URL: 'http://localhost:41998' };
    expect(isTestDatabaseServer('isaflow_golden', loop)).toBe(true);
    expect(isTestDatabaseServer('isaflow_dev', { ...loop, DATABASE_URL: url('isaflow_dev') })).toBe(false);
  });

  it('usesOnlyDatabase wants every pool on the one database', () => {
    expect(usesOnlyDatabase('isaflow_e2e', { DATABASE_URL: url('isaflow_e2e'), APP_DATABASE_URL: url('isaflow_e2e'), X: '' })).toBe(true);
    expect(usesOnlyDatabase('isaflow_e2e', { DATABASE_URL: url('isaflow_e2e'), APP_DATABASE_URL: url('isaflow') })).toBe(false);
    expect(usesOnlyDatabase('isaflow_e2e', { DATABASE_URL: url('isaflow_e2e', '?host=elsewhere') })).toBe(false);
    expect(usesOnlyDatabase(undefined, {})).toBe(false);
  });
});

describe('GET /api/health/test-database', () => {
  async function ask(method = 'GET'): Promise<{ status: number; body: unknown }> {
    const out = { status: 0, body: undefined as unknown };
    const res = {
      setHeader: () => undefined,
      status(code: number) { out.status = code; return this; },
      json(body: unknown) { out.body = body; return this; },
    } as unknown as NextApiResponse;
    await handler({ method } as NextApiRequest, res);
    return out;
  }
  const only = (database: string): void => {
    for (const k of Object.keys(process.env)) if (k.includes('DATABASE_URL')) vi.stubEnv(k, '');
    vi.stubEnv('DATABASE_URL', url(database));
    for (const k of ['GOTRUE_URL', 'SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL']) vi.stubEnv(k, '');
  };
  const MARKER = '0b7f4a52-2a56-4c45-9d6e-6a3f1e0c7a11';
  async function askWith(marker: unknown): Promise<unknown> {
    const out = { body: undefined as unknown };
    const res = { setHeader: () => undefined, status() { return this; }, json(body: unknown) { out.body = body; return this; } } as unknown as NextApiResponse;
    await handler({ method: 'GET', query: { marker } } as unknown as NextApiRequest, res);
    return out.body;
  }

  it('with a marker it also says whether the database carries it, and never asks the catalog for anything else', async () => {
    only('isaflow_e2e');
    db.name = 'isaflow_e2e';
    expect(await askWith(MARKER)).toEqual({ testDatabase: false, sameDatabase: false });
    db.found = true;
    expect(await askWith(MARKER)).toEqual({ testDatabase: false, sameDatabase: true });
    expect(db.asked.at(-1)).toEqual([`app.e2e_marker=${MARKER}`]);
  });

  it('a marker that is on the database still does not count while a pool is on another database', async () => {
    only('isaflow_e2e');
    vi.stubEnv('APP_DATABASE_URL', url('isaflow'));
    db.name = 'isaflow_e2e';
    db.found = true;
    expect(await askWith(MARKER)).toEqual({ testDatabase: false, sameDatabase: false });
  });

  it.each([undefined, '', 'x', `${MARKER}'; drop table t; --`, [MARKER, MARKER], 5])('a marker that is not one uuid (%j) is not asked at all', async (marker) => {
    only('isaflow_dev');
    db.found = true;
    expect(await askWith(marker)).toEqual({ testDatabase: true });
    expect(db.asked).toEqual([]);
  });

  it('answers the one boolean for the connected database and the server env', async () => {
    only('isaflow_dev');
    expect(await ask()).toEqual({ status: 200, body: { testDatabase: true } });
    db.name = 'isaflow';
    expect(await ask()).toEqual({ status: 200, body: { testDatabase: false } });
    db.name = 'isaflow_dev';
    only('isaflow');
    expect(await ask()).toEqual({ status: 200, body: { testDatabase: false } });
  });

  it('says no when the database cannot be asked, and to any method but GET', async () => {
    only('isaflow_dev');
    db.fails = true;
    expect(await ask()).toEqual({ status: 503, body: { testDatabase: false } });
    expect(await ask('POST')).toEqual({ status: 405, body: { testDatabase: false } });
  });
});
