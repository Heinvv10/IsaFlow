/**
 * #2031: what one run of a recurring template writes. The next run date is counted from the date the template was due on,
 * not from the day it was run, and every date is the South African one. The database, the row lock and the document
 * writers are mocked; tests/integration/recurring-next-run.int.test.ts runs the same path on PostgreSQL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/neon', () => ({ sql: vi.fn(async () => []) }));
vi.mock('@/modules/accounting/services/core/recurringTemplateLock', () => ({ lockRecurringTransactionTemplate: vi.fn() }));
vi.mock('@/modules/accounting/services/core/recurringTransactionInvoices', () => ({
  mintRecurringCustomerInvoice: vi.fn(async () => ({ entityId: 'ci-1', posted: false })),
  mintRecurringSupplierInvoice: vi.fn(async () => ({ entityId: 'si-1', posted: false })),
}));
vi.mock('@/modules/accounting/services/gl/journalEntryService', () => ({
  createJournalEntry: vi.fn(async () => ({ id: 'je-1' })), postJournalEntry: vi.fn(),
}));
vi.mock('@/modules/accounting/services/gl/dimensions/costCentrePick', () => ({
  placeCostCentres: vi.fn(async () => ({ lines: [], warnings: [] })),
}));
vi.mock('@/modules/accounting/services/gl/dimensions/dimensionPolicy', () => ({ assertNewJournalDimensions: vi.fn() }));
vi.mock('@/modules/accounting/services/gl/manualJournalApproval', () => ({
  newManualJournalGate: vi.fn(async () => ({ enforced: false, held: false })), settleUnattendedJournal: vi.fn(),
}));
vi.mock('@/modules/accounting/services/gl/manualJournalAuthors', () => ({ templateAuthors: vi.fn(async () => []) }));

import { sql } from '@/lib/neon';
import { lockRecurringTransactionTemplate } from '@/modules/accounting/services/core/recurringTemplateLock';
import { mintRecurringCustomerInvoice } from '@/modules/accounting/services/core/recurringTransactionInvoices';
import { createJournalEntry } from '@/modules/accounting/services/gl/journalEntryService';
import { executeRecurring } from '@/modules/accounting/services/core/recurringTransactionService';

const row = (frequency: string, nextRunDate: string | null, entityType = 'customer_invoice') => ({
  id: 't1', company_id: 'c1', name: 'Retainer', entity_type: entityType, template_data: {}, frequency,
  next_run_date: nextRunDate, last_run_date: null, is_active: true, auto_post: false, created_by: 'u1', is_due: true,
});

/** The values the run's UPDATE of the schedule was sent: [last_run_date, next_run_date]. */
function written(): unknown[] {
  const update = vi.mocked(sql).mock.calls.find(([text]) => (text as unknown as string[]).join('?').includes('SET last_run_date'));
  return update!.slice(1, 3);
}

async function run(template: ReturnType<typeof row>) {
  vi.mocked(lockRecurringTransactionTemplate).mockResolvedValueOnce(template);
  await executeRecurring('c1', 't1', 'u1');
  return written();
}

beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-04-10T10:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

describe('the next run date after a run', () => {
  it('keeps the schedule day when the run is late', async () => {
    expect(await run(row('monthly', '2026-04-05'))).toEqual(['2026-04-10', '2026-05-05']);
  });

  it('skips the periods already missed and makes one document', async () => {
    expect(await run(row('monthly', '2026-01-31'))).toEqual(['2026-04-10', '2026-04-30']);
    expect(mintRecurringCustomerInvoice).toHaveBeenCalledTimes(1);
  });

  it('keeps the weekday of a weekly template that is weeks late', async () => {
    expect(await run(row('weekly', '2026-03-02'))).toEqual(['2026-04-10', '2026-04-13']);
  });

  it('moves past a period that falls due on the day of the run', async () => {
    expect(await run(row('monthly', '2026-03-10'))).toEqual(['2026-04-10', '2026-05-10']);
  });

  it('a daily template is next due tomorrow', async () => {
    expect(await run(row('daily', '2026-03-01'))).toEqual(['2026-04-10', '2026-04-11']);
  });

  it('counts from today only when the template has no date', async () => {
    expect(await run(row('monthly', null))).toEqual(['2026-04-10', '2026-05-10']);
  });
});

describe('a run at 00:30 South African time, 22:30 UTC the day before', () => {
  beforeEach(() => { vi.setSystemTime(new Date('2026-02-28T22:30:00Z')); });

  it('asks whether it is due, and dates the run, on the South African day', async () => {
    expect(await run(row('monthly', '2026-03-01'))).toEqual(['2026-03-01', '2026-04-01']);
    expect(lockRecurringTransactionTemplate).toHaveBeenCalledWith('c1', 't1', '2026-03-01');
    expect(vi.mocked(mintRecurringCustomerInvoice).mock.calls[0]![3]).toBe('2026-03-01');
  });

  it('dates a journal on the South African day', async () => {
    await run(row('monthly', '2026-03-01', 'journal_entry'));
    expect(vi.mocked(createJournalEntry).mock.calls[0]![1]).toMatchObject({ entryDate: '2026-03-01' });
  });
});
