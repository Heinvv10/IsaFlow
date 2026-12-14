import { describe, expect, it } from 'vitest';
import { isQaLoginEmail, qaLoginRefused } from '@/lib/auth/qaAccountGate';
import { GOLDEN_SLOTS, REPORTING_QA_APPROVER_EMAIL, REPORTING_QA_EMAIL, W6_EMAIL, legacyEmail, slotEmail, missingGoTrueSetting } from '../../../scripts/ci/golden/slotConfig';

const DEV = { DATABASE_URL: 'postgresql://p@127.0.0.1:5999/isaflow_dev' };
const PROD = { DATABASE_URL: 'postgresql://p@127.0.0.1:5999/isaflow' };

describe('isQaLoginEmail', () => {
  it.each(['golden-slot-3@isaflow.co.za', 'GOLDEN-SLOT-12@isaflow.co.za', 'golden-qa-w6@isaflow.co.za', 'reporting-qa@isaflow.co.za',
    'reporting-qa-approver@isaflow.co.za', 'golden-slot-1@isaflow.dev'])('%s is a QA login', (e) => expect(isQaLoginEmail(e)).toBe(true));
  it.each(['hein@isaflow.co.za', 'golden-slot-3@gmail.com', 'xgolden-slot-3@isaflow.co.za', 'golden-slot-@isaflow.co.za', 'deploy-verify@isaflow.co.za'])(
    '%s is not', (e) => expect(isQaLoginEmail(e)).toBe(false));
});

describe('qaLoginRefused', () => {
  it('refuses a QA login on a server that is not dev/CI, whatever it holds', () => {
    expect(qaLoginRefused('golden-slot-3@isaflow.co.za', PROD)).toBe(true);
    expect(qaLoginRefused('golden-slot-3@isaflow.co.za', {})).toBe(true);
    expect(qaLoginRefused('golden-slot-3@isaflow.co.za', { ...DEV, APP_DATABASE_URL: PROD.DATABASE_URL })).toBe(true);
  });
  it('admits a QA login on a dev or CI server (it owns non-demo sandbox companies there)', () => {
    expect(qaLoginRefused('golden-slot-3@isaflow.co.za', DEV)).toBe(false);
    expect(qaLoginRefused('reporting-qa@isaflow.co.za', { DATABASE_URL: 'postgresql://p@127.0.0.1:5999/isaflow_golden' })).toBe(false);
  });
  it('never touches a normal user or the Deploy Verification login', () => {
    expect(qaLoginRefused('hein@isaflow.co.za', PROD)).toBe(false);
    expect(qaLoginRefused('deploy-verify@isaflow.co.za', PROD)).toBe(false);
  });
});

describe('parity with the accounts scripts/ci/golden/slotConfig.ts creates', () => {
  it('every slot, W6 and reporting-QA address (and its legacy form) is gated', () => {
    const all = [...Array.from({ length: GOLDEN_SLOTS }, (_, i) => slotEmail(i + 1)), W6_EMAIL, REPORTING_QA_EMAIL, REPORTING_QA_APPROVER_EMAIL];
    for (const e of all) { expect(isQaLoginEmail(e), e).toBe(true); expect(isQaLoginEmail(legacyEmail(e)), legacyEmail(e)).toBe(true); }
  });
  it('whitespace around the address does not slip past', () => { expect(isQaLoginEmail(' golden-slot-1@isaflow.co.za ')).toBe(true); });
});

describe('missingGoTrueSetting (the slot provisioner)', () => {
  const get = (m: Record<string, string>) => (k: string) => m[k];
  it('wants a GoTrue URL and either admin key', () => {
    expect(missingGoTrueSetting(get({}))).toBe('GOTRUE_URL');
    expect(missingGoTrueSetting(get({ GOTRUE_URL: 'u' }))).toMatch(/GOTRUE_SERVICE_ROLE_KEY/);
    expect(missingGoTrueSetting(get({ GOTRUE_URL: 'u', GOTRUE_SERVICE_ROLE_KEY: 'k' }))).toBeNull();
    expect(missingGoTrueSetting(get({ GOTRUE_URL: 'u', SUPABASE_SERVICE_ROLE_KEY: 'k' }))).toBeNull();
    const dev = 'http://100.96.203.105:7791/auth/v1';
    expect(missingGoTrueSetting(get({ GOTRUE_URL: dev, SUPABASE_SERVICE_ROLE_KEY: 'shared' }))).toBe('GOTRUE_SERVICE_ROLE_KEY');
    expect(missingGoTrueSetting(get({ GOTRUE_URL: dev + '/', GOTRUE_SERVICE_ROLE_KEY: 'k' }))).toBeNull();
  });
});
