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

const row = (frequency: string, nextRunDate: string | null, entityType = 'customer_invoice', anchorDay: number | null = null) => ({
  id: 't1', company_id: 'c1', name: 'Retainer', entity_type: entityType, template_data: {}, frequency,
  next_run_date: nextRunDate, anchor_day: anchorDay, last_run_date: null, is_active: true, auto_post: false,
  created_by: 'u1', is_due: true,
});

/** The values the run's UPDATE of the schedule was sent: [last_run_date, next_run_date, anchor_day]. */
function written(): unknown[] {
  const update = vi.mocked(sql).mock.calls.filter(([text]) => (text as unknown as string[]).join('?').includes('SET last_run_date')).at(-1);
  return update!.slice(1, 4);
}

async function run(template: ReturnType<typeof row>) {
  vi.mocked(lockRecurringTransactionTemplate).mockResolvedValueOnce(template);
  await executeRecurring('c1', 't1', 'u1');
  return written();
}

/** `count` runs, each made on the day it falls due, each reading the date and anchor the one before it wrote. */
async function runs(from: string, frequency: string, count: number, anchorDay: number | null = null) {
  let next = from;
  let anchor = anchorDay;
  const dates: string[] = [];
  for (let i = 0; i < count; i++) {
    vi.setSystemTime(new Date(`${next}T10:00:00Z`));
    [, next, anchor] = await run(row(frequency, next, 'customer_invoice', anchor)) as [string, string, number | null];
    dates.push(next);
  }
  return dates;
}

beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-04-10T10:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

describe('the next run date after a run', () => {
  it('keeps the schedule day when the run is late', async () => {
    expect(await run(row('monthly', '2026-04-05'))).toEqual(['2026-04-10', '2026-05-05', 5]);
  });

  it('skips the periods already missed and makes one document', async () => {
    expect(await run(row('monthly', '2026-01-31'))).toEqual(['2026-04-10', '2026-04-30', 31]);
    expect(mintRecurringCustomerInvoice).toHaveBeenCalledTimes(1);
  });

  it('keeps the weekday of a weekly template that is weeks late', async () => {
    expect(await run(row('weekly', '2026-03-02'))).toEqual(['2026-04-10', '2026-04-13', null]);
  });

  it('moves past a period that falls due on the day of the run', async () => {
    expect(await run(row('monthly', '2026-03-10'))).toEqual(['2026-04-10', '2026-05-10', 10]);
  });

  it('a daily template is next due tomorrow', async () => {
    expect(await run(row('daily', '2026-03-01'))).toEqual(['2026-04-10', '2026-04-11', null]);
  });

  it('counts from today only when the template has no date', async () => {
    expect(await run(row('monthly', null))).toEqual(['2026-04-10', '2026-05-10', 10]);
  });
});

describe('month ends, over successive runs', () => {
  it.each([
    ['2026-01-28', ['2026-02-28', '2026-03-28', '2026-04-28', '2026-05-28']],
    ['2026-01-29', ['2026-02-28', '2026-03-29', '2026-04-29', '2026-05-29']],
    ['2026-01-30', ['2026-02-28', '2026-03-30', '2026-04-30', '2026-05-30']],
    ['2026-01-31', ['2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31']],
    ['2028-01-28', ['2028-02-28', '2028-03-28', '2028-04-28', '2028-05-28']],
    ['2028-01-29', ['2028-02-29', '2028-03-29', '2028-04-29', '2028-05-29']],
    ['2028-01-30', ['2028-02-29', '2028-03-30', '2028-04-30', '2028-05-30']],
    ['2028-01-31', ['2028-02-29', '2028-03-31', '2028-04-30', '2028-05-31']],
  ])('monthly from %s comes back to its own day after February', async (from, dates) => {
    expect(await runs(from, 'monthly', 4)).toEqual(dates);
  });

  it('quarterly from 30 November is on the 30th again after February', async () => {
    expect(await runs('2026-11-30', 'quarterly', 3)).toEqual(['2027-02-28', '2027-05-30', '2027-08-30']);
  });

  it('quarterly from 31 August stays on the last day', async () => {
    expect(await runs('2026-08-31', 'quarterly', 3)).toEqual(['2026-11-30', '2027-02-28', '2027-05-31']);
  });

  it('yearly from 29 February is on the 29th again in the next leap year', async () => {
    expect(await runs('2028-02-29', 'annually', 4)).toEqual(['2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']);
  });

  it('a late run that walks through February keeps the day', async () => {
    expect(await run(row('monthly', '2026-01-30'))).toEqual(['2026-04-10', '2026-04-30', 30]);
    vi.setSystemTime(new Date('2026-04-30T10:00:00Z'));
    expect(await run(row('monthly', '2026-04-30', 'customer_invoice', 30))).toEqual(['2026-04-30', '2026-05-30', 30]);
  });
});

describe('the stored anchor day', () => {
  it('a row with none takes the day of its next run date: a clamp made before it was stored stays', async () => {
    expect(await runs('2026-02-28', 'monthly', 2)).toEqual(['2026-03-28', '2026-04-28']);
  });

  it('one that explains a clamped date is kept', async () => {
    expect(await runs('2026-02-28', 'monthly', 2, 31)).toEqual(['2026-03-31', '2026-04-30']);
  });

  it('one that does not explain the next run date gives way to it', async () => {
    expect(await run(row('monthly', '2026-04-05', 'customer_invoice', 31))).toEqual(['2026-04-10', '2026-05-05', 5]);
  });

  it('a date the previous release wrote in between wins over the anchor left behind', async () => {
    expect(await runs('2026-01-31', 'monthly', 1)).toEqual(['2026-02-28']); // stores 31
    // The old code then runs it on 23 March and writes 23 April, leaving anchor_day at 31.
    vi.setSystemTime(new Date('2026-04-23T10:00:00Z'));
    expect(await run(row('monthly', '2026-04-23', 'customer_invoice', 31))).toEqual(['2026-04-23', '2026-05-23', 23]);
  });
});

describe('a run at 00:30 South African time, 22:30 UTC the day before', () => {
  beforeEach(() => { vi.setSystemTime(new Date('2026-02-28T22:30:00Z')); });

  it('asks whether it is due, and dates the run, on the South African day', async () => {
    expect(await run(row('monthly', '2026-03-01'))).toEqual(['2026-03-01', '2026-04-01', 1]);
    expect(lockRecurringTransactionTemplate).toHaveBeenCalledWith('c1', 't1', '2026-03-01');
    expect(vi.mocked(mintRecurringCustomerInvoice).mock.calls[0]![3]).toBe('2026-03-01');
  });

  it('dates a journal on the South African day', async () => {
    await run(row('monthly', '2026-03-01', 'journal_entry'));
    expect(vi.mocked(createJournalEntry).mock.calls[0]![1]).toMatchObject({ entryDate: '2026-03-01' });
  });
});
