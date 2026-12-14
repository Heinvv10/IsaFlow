import { describe, expect, it } from 'vitest';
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
