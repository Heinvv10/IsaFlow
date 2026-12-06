/**
 * Bugsink fe7fc96d / 3f0ee885: the AI summary/commentary catch blocks logged only
 * err.message (often empty for SDK connection/abort errors), so the cause was invisible.
 * The log call must carry the Error itself plus name, message and cause.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { create, logError } = vi.hoisted(() => ({ create: vi.fn(), logError: vi.fn() }));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create };
  },
}));
vi.mock('@/lib/logger', () => ({ log: { error: logError, warn: vi.fn(), info: vi.fn() } }));

import {
  errorDetail,
  generateExecutiveSummary,
  generateSectionCommentary,
} from '@/modules/accounting/services/afs/packAiSummaryService';

function failure(): Error {
  const err = new Error('Connection error.', { cause: new Error('getaddrinfo ENOTFOUND api.anthropic.com') });
  err.name = 'APIConnectionError';
  return err;
}

describe('packAiSummaryService error logging', () => {
  beforeEach(() => {
    create.mockReset();
    logError.mockReset();
  });

  it('logs the underlying error for section commentary and keeps the fallback text', async () => {
    const err = failure();
    create.mockRejectedValue(err);

    const result = await generateSectionCommentary({
      sectionType: 'income_statement',
      sectionData: {},
      companyName: 'Acme',
      period: '2026-10',
      priorData: null,
    });

    expect(result).toBe('AI commentary unavailable for this section.');
    expect(logError).toHaveBeenCalledTimes(1);
    const [message, data, component] = logError.mock.calls[0];
    expect(message).toBe('Section commentary failed');
    expect(component).toBe('packAiSummaryService');
    expect(data).toMatchObject({
      sectionType: 'income_statement',
      error: err,
      errorName: 'APIConnectionError',
      errorMessage: 'Connection error.',
    });
    expect((data.cause as Error).message).toContain('ENOTFOUND');
  });

  it('logs the underlying error for the executive summary and keeps the fallback text', async () => {
    const err = failure();
    create.mockRejectedValue(err);

    const result = await generateExecutiveSummary({
      companyName: 'Acme',
      period: '2026-10',
      revenue: 1,
      priorRevenue: null,
      grossMarginPct: 1,
      priorGrossMarginPct: null,
      ebitda: 1,
      closingCash: 1,
      cashChange: 1,
      debtorDays: 1,
      priorDebtorDays: null,
      overdueDebtors: 1,
      topRevenueAccount: 'Sales',
      revenueMovement: 1,
      topExpenseAccount: 'Rent',
      expenseMovement: 1,
      kpis: [],
    });

    expect(result).toBe('AI summary unavailable for this period.');
    const [message, data] = logError.mock.calls[0];
    expect(message).toBe('Executive summary generation failed');
    expect(data).toMatchObject({ period: '2026-10', error: err, errorName: 'APIConnectionError' });
    expect((data.cause as Error).message).toContain('ENOTFOUND');
  });

  it('describes non-Error rejections', () => {
    expect(errorDetail('boom')).toEqual({ error: 'boom', errorName: 'string', errorMessage: 'boom' });
  });
});
