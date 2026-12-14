import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminHeaders } from '@/lib/auth/gotrue';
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
