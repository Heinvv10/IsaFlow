/**
 * PATCH /api/accounting/tax-directives/[id] with status 'approved', by a user who may approve nothing (idMayDecide): one
 * answer, 403 with ID_MAY_NOT_DECIDE, whether the app judges it (a pending directive) or the database does (one approved
 * already: migration 1065's trigger, RA002). Any other error stays an error. The real route and service; only the reads and
 * the write are scripted. The same through the database: tests/integration/w7-aab-decider-rule-paths.int.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

vi.mock('@/lib/auth/permissionService', async (orig) => (await import('../helpers/modulePermissionMock')).permissionServiceAllowing(await orig<object>()));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/auth', () => ({ withAuth: (h: unknown) => h }));
vi.mock('@/lib/auth/withCsrf', () => ({ withCsrf: (h: unknown) => h }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (h: unknown) => h }));
vi.mock('@/lib/auth/impersonationGuard', async (orig) => ({ ...(await orig<object>()), assertNotImpersonating: vi.fn() }));
vi.mock('@/lib/neon', async (orig) => ({ ...(await orig<object>()), sql: vi.fn(), withSavepoint: vi.fn((_name: string, fn: () => unknown) => fn()) }));

import { sql, withSavepoint } from '@/lib/neon';
import { ID_MAY_NOT_DECIDE } from '@/modules/accounting/services/gl/approvalRank';
import handler from '../../../pages/api/accounting/tax-directives/[id]';

const C = '11111111-1111-4111-8111-111111111111';
const D = '22222222-2222-4222-8222-222222222222';
const statements: string[] = [];

/** The directive is `status`; the UPDATE raises `refusal`. */
function database(status: string, refusal: Error) {
  vi.mocked(sql).mockImplementation((async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    statements.push(text);
    if (/UPDATE tax_directives/.test(text)) throw refusal;
    return /FROM tax_directives[\s\S]*FOR UPDATE/.test(text) ? [{ id: D, directive_number: null, status }] : [];
  }) as never);
}
async function approve() {
  const req = { method: 'PATCH', query: { id: D }, body: { status: 'approved' }, companyId: C, companyRole: 'manager', user: { id: 'import-bot-1' }, headers: {}, cookies: {} } as unknown as NextApiRequest;
  const res = { statusCode: 0, sent: undefined as unknown, setHeader() { return this; }, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.sent = p; return this; }, end() { return this; } };
  await (handler as (a: NextApiRequest, b: NextApiResponse) => unknown)(req, res as unknown as NextApiResponse);
  return { status: res.statusCode, error: (res.sent as { error?: { code?: string; message?: string } }).error };
}
const raised = (code: string) => Object.assign(new Error('from the database'), { code });
const updates = () => statements.filter((x) => /UPDATE tax_directives/.test(x)).length;

beforeEach(() => { statements.length = 0; vi.mocked(sql).mockReset(); vi.mocked(withSavepoint).mockClear(); });

describe('approving a tax directive as a user who may approve nothing', () => {
  it('is one refusal, whether the directive is pending or approved already', async () => {
    database('pending', raised('RA002'));
    const judged = await approve();
    expect([judged.status, judged.error?.message, updates()]).toEqual([403, ID_MAY_NOT_DECIDE, 0]);
    database('approved', raised('RA002'));
    expect(await approve()).toEqual(judged);
    expect(updates()).toBe(1);
    expect(vi.mocked(withSavepoint).mock.calls.map(([name]) => name)).toContain('tax_directive_write'); // undone before the 403 is committed
  });

  it('any other database error is not answered as a refusal', async () => {
    database('approved', raised('23514'));
    await expect(approve()).rejects.toMatchObject({ code: '23514' });
  });
});
