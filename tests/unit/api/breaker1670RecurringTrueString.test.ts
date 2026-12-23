/** BREAKER R2-C (#1670), ported: the create guard compared `post !== true`; now a non-boolean autoPost is refused 400 (zod) on POST and PUT.
 * Original:  the autoPost create guard compares `post !== true`; autoPost "true" passes it and is stored as TRUE by pg. */
import { describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { permissionDb, permissionSql } from '../helpers/permissionSqlMock';
const C = '11111111-1111-4111-8111-111111111111', U = '99999999-9999-4999-8999-999999999999';
const db = permissionDb();
db.members.set(`${C}:${U}`, 'manager'); db.rows.set(`${C}:${U}:suppliers`, { can_read: true, can_write: true, can_export: true, can_approve: false });
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/auth', () => ({ withAuth: (h: unknown) => h, withWriteAccess: (h: unknown) => h }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (h: unknown) => h }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (h: unknown) => h }));
vi.mock('@/lib/neon', () => ({ sql: vi.fn() }));
vi.mock('@/modules/accounting/services/core/recurringTransactionService', async (o) => ({ ...(await o<object>()), createRecurringTemplate: vi.fn(async () => ({ id: 't1' })), updateRecurringTemplate: vi.fn(async () => ({ id: 't1' })) }));
import { sql } from '@/lib/neon';
import { createRecurringTemplate, updateRecurringTemplate } from '@/modules/accounting/services/core/recurringTransactionService';
import handler from '../../../pages/api/accounting/recurring-transactions';
import { RecurringTemplateEditConflict } from '@/modules/accounting/services/core/recurringTemplateEditBasis';
import { assertRunDay } from '@/modules/accounting/services/core/recurringTemplateSchedule';
const call = async (method: string, body: unknown) => {
  const req = { method, query: {}, body, companyId: C, companyRole: 'manager', user: { id: U } } as unknown as NextApiRequest;
  const res = { statusCode: 200, sent: undefined as unknown, setHeader() { return this; }, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.sent = p; return this; }, end() { return this; } };
  await (handler as (q: NextApiRequest, s: NextApiResponse) => Promise<unknown>)(req, res as unknown as NextApiResponse);
  return res;
};
describe('R2-C', () => {
  it('create with autoPost "true" is refused like autoPost true', async () => {
    vi.mocked(sql).mockImplementation(permissionSql(db) as never);
    const base = { name: 'Rent', entityType: 'supplier_invoice', templateData: {}, frequency: 'monthly' };
    expect((await call('POST', { ...base, autoPost: true })).statusCode).toBe(403);
    const r = await call('POST', { ...base, autoPost: 'true' });
    expect(r.statusCode).toBe(400); // refused: a non-boolean autoPost is a 400 before the approve rule
    expect(createRecurringTemplate).not.toHaveBeenCalled();
  });
  it('PUT with autoPost 1 is refused', async () => {
    vi.mocked(sql).mockImplementation(permissionSql(db, (t) => t.includes('recurring_transaction_templates') ? [{ entity_type: 'supplier_invoice', auto_post: false }] : []) as never);
    const r = await call('PUT', { id: '55555555-5555-4555-8555-555555555555', autoPost: 1 });
    expect(r.statusCode).toBe(400);
    expect(updateRecurringTemplate).not.toHaveBeenCalled();
  });
});

describe('a chosen run day (#2031)', () => {
  const owner = `${C}:${U}`;
  const body = { name: 'Rent', entityType: 'supplier_invoice', templateData: {}, frequency: 'monthly', nextRunDate: '2027-02-28' };

  it('anchorDay 1 to 31 reaches create and update; anything else is refused 400', async () => {
    db.members.set(owner, 'owner');
    vi.mocked(sql).mockImplementation(permissionSql(db, (t) => t.includes('recurring_transaction_templates') ? [{ entity_type: 'supplier_invoice', auto_post: false }] : []) as never);
    vi.mocked(createRecurringTemplate).mockClear();
    vi.mocked(updateRecurringTemplate).mockClear();
    await call('POST', { ...body, anchorDay: 31 });
    await call('PUT', { id: '55555555-5555-4555-8555-555555555555', anchorDay: 28 });
    expect(vi.mocked(createRecurringTemplate).mock.calls[0]![2]).toMatchObject({ anchorDay: 31 });
    expect(vi.mocked(updateRecurringTemplate).mock.calls[0]![2]).toMatchObject({ anchorDay: 28 });
    for (const anchorDay of ['28', 0, 32, 1.5]) {
      expect((await call('POST', { ...body, anchorDay })).statusCode).toBe(400);
      expect((await call('PUT', { id: '55555555-5555-4555-8555-555555555555', anchorDay })).statusCode).toBe(400);
    }
    expect(createRecurringTemplate).toHaveBeenCalledTimes(1);
    expect(updateRecurringTemplate).toHaveBeenCalledTimes(1);
  });
});

describe('a save from an older copy of the template', () => {
  const id = '55555555-5555-4555-8555-555555555555';
  const stored = () => vi.mocked(sql).mockImplementation(permissionSql(db, (t) => t.includes('recurring_transaction_templates') ? [{ entity_type: 'supplier_invoice', auto_post: false }] : []) as never);

  it('the loaded version reaches the service and a conflict is answered 409 with its code', async () => {
    db.members.set(`${C}:${U}`, 'owner');
    stored();
    vi.mocked(updateRecurringTemplate).mockReset().mockRejectedValueOnce(new RecurringTemplateEditConflict('RECURRING_TEMPLATE_EDIT_CONFLICT', 'Changed since you opened it.'));
    const r = await call('PUT', { id, name: 'Rent', version: 4 });
    expect(vi.mocked(updateRecurringTemplate).mock.calls[0]![2]).toMatchObject({ version: 4 });
    expect(r.statusCode).toBe(409);
    expect(JSON.stringify(r.sent)).toContain('RECURRING_TEMPLATE_EDIT_CONFLICT');
    expect(JSON.stringify(r.sent)).toContain('Changed since you opened it.');
  });

  it('a version that is not a positive whole number is refused 400', async () => {
    stored();
    vi.mocked(updateRecurringTemplate).mockClear();
    for (const version of ['4', 0, 1.5]) expect((await call('PUT', { id, name: 'Rent', version })).statusCode).toBe(400);
    expect(updateRecurringTemplate).not.toHaveBeenCalled();
  });
});

describe('a day that does not fit (#2031)', () => {
  it('is answered 400 with the sentence, on create and on update', async () => {
    db.members.set(`${C}:${U}`, 'owner');
    vi.mocked(sql).mockImplementation(permissionSql(db, (t) => t.includes('recurring_transaction_templates') ? [{ entity_type: 'supplier_invoice', auto_post: false }] : []) as never);
    const refuse = async () => { assertRunDay('2027-02-28', 'monthly', 27); return { id: 't1' } as never; };
    vi.mocked(createRecurringTemplate).mockImplementationOnce(refuse);
    vi.mocked(updateRecurringTemplate).mockImplementationOnce(refuse);
    const base = { name: 'Rent', entityType: 'supplier_invoice', templateData: {}, frequency: 'monthly' };
    for (const r of [await call('POST', base), await call('PUT', { id: '55555555-5555-4555-8555-555555555555', name: 'Rent' })]) {
      expect(r.statusCode).toBe(400);
      expect(JSON.stringify(r.sent)).toContain('Day 27 does not fit a next run date of 2027-02-28: choose 28 to 31, or change the date.');
    }
  });
});
