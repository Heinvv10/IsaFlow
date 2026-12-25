/**
 * insertCompanyMembership: a savepoint around the caller's company_users INSERT, and ONE retry, only for a 23505 on
 * company_users_company_id_lower_user_id_key. Every other error (another constraint's 23505 included) is thrown at
 * once, never retried. The race itself, against Postgres: tests/integration/invite-accept-membership-twin-race.int.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ events: [] as string[] }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/neon', () => ({
  // The request-transaction path: withSavepoint's contract (rolls back to the savepoint and re-throws).
  withSavepoint: async <T,>(name: string, fn: () => Promise<T>): Promise<T> => {
    h.events.push(`withSavepoint ${name}`);
    try { return await fn(); } catch (err) { h.events.push('withSavepoint rolled back'); throw err; }
  },
}));

import { insertCompanyMembership, isMembershipCaseRace, MEMBERSHIP_CASE_KEY } from '@/lib/companyMembershipInsert';
import { log } from '@/lib/logger';

const pgError = (code: string, constraint: string) => Object.assign(new Error(`${code} on ${constraint}`), { code, constraint });
const RACE = () => pgError('23505', MEMBERSHIP_CASE_KEY);

function client(failOn?: string) {
  return {
    query: vi.fn(async (text: string) => {
      h.events.push(text);
      if (failOn && text.startsWith(failOn)) throw new Error(`${failOn} failed`);
      return { rows: [] };
    }),
  };
}
/** An insert that answers each call from `outcomes` in turn (an Error is thrown). */
function insert(...outcomes: Array<unknown>) {
  let n = 0;
  return vi.fn(async () => {
    const o = outcomes[n++];
    h.events.push('INSERT');
    if (o instanceof Error) throw o;
    return o;
  });
}

beforeEach(() => { h.events.length = 0; vi.mocked(log.warn).mockClear(); });

describe('on a client the caller owns', () => {
  it('no error: one INSERT inside a released savepoint, its result returned', async () => {
    const ins = insert('row');
    await expect(insertCompanyMembership(client(), ins)).resolves.toBe('row');
    expect(h.events).toEqual(['SAVEPOINT company_membership_insert', 'INSERT', 'RELEASE SAVEPOINT company_membership_insert']);
  });

  it('a 23505 on the case key: rolled back to the savepoint and run once more', async () => {
    const ins = insert(RACE(), 'row');
    await expect(insertCompanyMembership(client(), ins)).resolves.toBe('row');
    expect(ins).toHaveBeenCalledTimes(2);
    expect(h.events).toEqual(['SAVEPOINT company_membership_insert', 'INSERT', 'ROLLBACK TO SAVEPOINT company_membership_insert', 'INSERT']);
  });

  it('a second 23505 on the case key is thrown, not retried again', async () => {
    const second = RACE();
    const ins = insert(RACE(), second, 'never');
    await expect(insertCompanyMembership(client(), ins)).rejects.toBe(second);
    expect(ins).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['23505 on the arbiter key', pgError('23505', 'company_users_company_id_user_id_key')],
    ['23505 on the primary key', pgError('23505', 'company_users_pkey')],
    ['23505 on a users email key', pgError('23505', 'users_email_lower_key')],
    ['another code on the case key', pgError('23503', MEMBERSHIP_CASE_KEY)],
    ['a serialization failure', pgError('40001', '')],
    ['a plain Error', new Error('boom')],
  ])('%s: thrown at once, never retried', async (_what, err) => {
    const ins = insert(err, 'never');
    await expect(insertCompanyMembership(client(), ins)).rejects.toBe(err);
    expect(ins).toHaveBeenCalledTimes(1);
    expect(h.events).toEqual(['SAVEPOINT company_membership_insert', 'INSERT', 'ROLLBACK TO SAVEPOINT company_membership_insert']);
  });

  it('a failed ROLLBACK TO is logged; the original error is the one thrown', async () => {
    const err = pgError('23503', 'company_users_company_id_fkey');
    await expect(insertCompanyMembership(client('ROLLBACK TO'), insert(err))).rejects.toBe(err);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('a failed SAVEPOINT runs no INSERT', async () => {
    const ins = insert('row');
    await expect(insertCompanyMembership(client('SAVEPOINT'), ins)).rejects.toThrow('SAVEPOINT failed');
    expect(ins).not.toHaveBeenCalled();
  });
});

describe('in the request transaction (client null)', () => {
  it('runs in withSavepoint, and retries a 23505 on the case key once', async () => {
    const ins = insert(RACE(), 'row');
    await expect(insertCompanyMembership(null, ins)).resolves.toBe('row');
    expect(h.events).toEqual(['withSavepoint company_membership_insert', 'INSERT', 'withSavepoint rolled back', 'INSERT']);
  });

  it('another 23505 is thrown, not retried', async () => {
    const err = pgError('23505', 'company_users_company_id_user_id_key');
    const ins = insert(err, 'never');
    await expect(insertCompanyMembership(null, ins)).rejects.toBe(err);
    expect(ins).toHaveBeenCalledTimes(1);
  });
});

describe('isMembershipCaseRace', () => {
  it('a value whose fields throw when read is no match, and does not throw', () => {
    const hostile = new Proxy({}, { get() { throw new Error('hostile'); } });
    expect(isMembershipCaseRace(hostile)).toBe(false);
    expect(isMembershipCaseRace(null)).toBe(false);
    expect(isMembershipCaseRace(RACE())).toBe(true);
  });
});
