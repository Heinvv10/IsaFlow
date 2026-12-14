import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminHeaders } from '@/lib/auth/gotrue';
import { adminListUserFactors } from '@/lib/auth/gotrue-mfa';
import { generateLink } from '@/lib/auth/gotrue-admin-link';
import { gotrueServiceKey } from '@/lib/auth/gotrueServiceKey';

describe('gotrueServiceKey', () => {
  it('prefers GOTRUE_SERVICE_ROLE_KEY (dev stack) over the shared key', () => {
    expect(gotrueServiceKey({ GOTRUE_SERVICE_ROLE_KEY: 'dev', SUPABASE_SERVICE_ROLE_KEY: 'shared' })).toBe('dev');
  });
  it('falls back to SUPABASE_SERVICE_ROLE_KEY (production)', () => {
    expect(gotrueServiceKey({ SUPABASE_SERVICE_ROLE_KEY: 'shared' })).toBe('shared');
    expect(gotrueServiceKey({ GOTRUE_SERVICE_ROLE_KEY: '', SUPABASE_SERVICE_ROLE_KEY: 'shared' })).toBe('shared');
  });
  it('throws when neither is set', () => { expect(() => gotrueServiceKey({})).toThrow(/not set/); });
});

describe('the GoTrue admin call sites use it', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  it('adminHeaders sends GOTRUE_SERVICE_ROLE_KEY when set, else the shared key', () => {
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'shared');
    vi.stubEnv('GOTRUE_SERVICE_ROLE_KEY', 'dev-key');
    expect(adminHeaders()).toEqual({ Authorization: 'Bearer dev-key', apikey: 'dev-key' });
    vi.stubEnv('GOTRUE_SERVICE_ROLE_KEY', '');
    expect(adminHeaders()).toEqual({ Authorization: 'Bearer shared', apikey: 'shared' });
  });
});

describe('every GoTrue admin client sends the GoTrue key, falling back to the shared one', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  async function seenKey(call: () => Promise<unknown>, gotrueKey: string): Promise<string | undefined> {
    vi.stubEnv('GOTRUE_URL', 'http://gotrue.test/auth/v1');
    vi.stubEnv('SUPABASE_ANON_KEY', 'anon');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'shared');
    vi.stubEnv('GOTRUE_SERVICE_ROLE_KEY', gotrueKey);
    let auth: string | undefined;
    vi.stubGlobal('fetch', async (_u: string, init: { headers: Record<string, string> }) => {
      auth = init.headers.Authorization;
      return new Response(JSON.stringify({ factors: [], action_link: 'http://x/?token=T', hashed_token: 'T' }), { status: 200 });
    });
    await call();
    return auth;
  }
  it.each([
    ['gotrue-mfa adminListUserFactors', () => adminListUserFactors('u1')],
    ['gotrue-admin-link generateLink', () => generateLink('magiclink', 'a@t.co')],
  ])('%s', async (_n, call) => {
    expect(await seenKey(call, 'dev-key')).toBe('Bearer dev-key');
    expect(await seenKey(call, '')).toBe('Bearer shared');
  });
});
