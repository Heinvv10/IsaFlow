import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ rows: [] as { isDemo: boolean }[] }));
vi.mock('@/lib/auth/liveCompanies', () => ({ listLiveCompanyMemberships: async () => m.rows }));
const { isQaLoginEmail, qaLoginHasRealMembership } = await import('@/lib/auth/qaAccountGate');

beforeEach(() => { m.rows = []; });

describe('isQaLoginEmail', () => {
  it.each(['golden-slot-3@isaflow.co.za', 'GOLDEN-SLOT-12@isaflow.co.za', 'golden-qa-w6@isaflow.co.za', 'reporting-qa@isaflow.co.za',
    'reporting-qa-approver@isaflow.co.za', 'golden-slot-1@isaflow.dev'])('%s is a QA login', (e) => expect(isQaLoginEmail(e)).toBe(true));
  it.each(['hein@isaflow.co.za', 'golden-slot-3@gmail.com', 'xgolden-slot-3@isaflow.co.za', 'golden-slot-@isaflow.co.za', 'deploy-verify@isaflow.co.za'])(
    '%s is not', (e) => expect(isQaLoginEmail(e)).toBe(false));
});

describe('qaLoginHasRealMembership', () => {
  it('refuses a QA login with any non-demo company', async () => {
    m.rows = [{ isDemo: true }, { isDemo: false }];
    expect(await qaLoginHasRealMembership('u', 'golden-slot-3@isaflow.co.za')).toBe(true);
  });
  it('admits a QA login whose companies are all demo', async () => {
    m.rows = [{ isDemo: true }];
    expect(await qaLoginHasRealMembership('u', 'golden-slot-3@isaflow.co.za')).toBe(false);
  });
  it('never looks at a normal user, whatever their companies', async () => {
    m.rows = [{ isDemo: false }];
    expect(await qaLoginHasRealMembership('u', 'hein@isaflow.co.za')).toBe(false);
  });
});
