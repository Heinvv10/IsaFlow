import { describe, expect, it } from 'vitest';
import { isQaLoginEmail, qaLoginRefused } from '@/lib/auth/qaAccountGate';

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
