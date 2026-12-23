/** The item-movement report's default range is the SAST month to date, not the UTC one. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

const { sql } = vi.hoisted(() => ({ sql: vi.fn(async () => []) }));
vi.mock('@/lib/neon', () => ({ sql, default: sql }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/auth', () => ({ withAuth: (h: unknown) => h, withWriteAccess: (h: unknown) => h }));
vi.mock('@/lib/api-error-handler', () => ({ withErrorHandler: (h: unknown) => h }));

import handler from '../../../pages/api/accounting/reports/item-movement';

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('item-movement default range', () => {
  it('at 00:30 SAST on the 1st is the new month, the 1st to the 1st', async () => {
    vi.stubEnv('TZ', 'Africa/Johannesburg');
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-30T22:30:00Z'));
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), send: vi.fn(), setHeader: vi.fn() };
    await handler({ method: 'GET', companyId: 'c1', query: {} } as unknown as NextApiRequest, res as unknown as NextApiResponse);
    const values = (sql.mock.calls[0] as unknown[]).slice(1);
    expect(values.filter((v) => typeof v === 'string' && /^\d{4}-/.test(v))).toEqual(['2026-05-01', '2026-05-01']);
  });
});
