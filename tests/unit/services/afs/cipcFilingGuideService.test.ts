/**
 * P3.5 (B1): the "CIPC annual return submitted" checklist item always
 * reported not-ready ("companies.cipc_annual_return_submitted column not
 * yet added") — the column now exists (mig 503); the service must read it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { sqlMock } = vi.hoisted(() => ({
  sqlMock: Object.assign(vi.fn(), { unsafe: vi.fn() }),
}));
vi.mock('@/lib/neon', () => ({
  sql: sqlMock,
  fmtDate: (val: unknown) => {
    if (!val) return '';
    const s = String(val);
    return s.includes('T') ? s.split('T')[0] : s;
  },
}));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

// The year end is the registry year's, whatever the company's declared start month.
const requireFiscalYear = vi.fn();
vi.mock('@/modules/accounting/services/gl/fiscalYearRegistry', () => ({
  requireFiscalYear: (...a: unknown[]) => requireFiscalYear(...a),
  assertDeclaredBasis: (_c: string, y: unknown) => y,
}));

const computePisScoreForDocument = vi.fn();
vi.mock('@/modules/accounting/services/afs/pisCalculatorService', () => ({
  computePisScoreForDocument: (...a: unknown[]) => computePisScoreForDocument(...a),
}));

import { generateCipcFilingGuide } from '@/modules/accounting/services/afs/cipcFilingGuideService';

function routeSql(handlers: Array<{ match: RegExp; rows: unknown[] }>) {
  sqlMock.mockImplementation((strings: TemplateStringsArray) => {
    const text = strings.join('?');
    const h = handlers.find((x) => x.match.test(text));
    return Promise.resolve(h ? h.rows : []);
  });
}

const BASE_DOC_ROW = {
  id: 'doc-1',
  fiscal_year: 2025,
  status: 'signed_off',
  pis_score: 10,
  reporting_framework: 'ifrs_smes',
  name: 'Acme (Pty) Ltd',
  registration_number: '2020/123456/07',
};

describe('generateCipcFilingGuide — CIPC annual return checklist item', () => {
  beforeEach(() => {
    sqlMock.mockReset();
    computePisScoreForDocument.mockReset();
    requireFiscalYear.mockReset();
    requireFiscalYear.mockResolvedValue({ fiscalYear: 2025, startDate: '2024-03-01', endDate: '2025-02-28' });
    computePisScoreForDocument.mockResolvedValue({
      total: 10,
      requiredAudit: 'voluntary',
      requiredCipcFiling: 'fas_only',
      dataUnavailable: [],
    });
  });

  it('reports not ready when the company has not submitted the annual return', async () => {
    routeSql([
      { match: /FROM afs_documents/, rows: [{ ...BASE_DOC_ROW, cipc_annual_return_submitted: false, cipc_annual_return_submitted_at: null }] },
      { match: /FROM afs_sections/, rows: [] },
    ]);

    const guide = await generateCipcFilingGuide('co-1', 'doc-1');
    const item = guide.documentsReady.find(d => d.label === 'CIPC annual return submitted');

    expect(item).toBeDefined();
    expect(item!.ready).toBe(false);
    expect(item!.detail).not.toMatch(/column not yet added/i);
  });

  it('reports ready with the submission date when the company has submitted the annual return', async () => {
    routeSql([
      {
        match: /FROM afs_documents/,
        rows: [{
          ...BASE_DOC_ROW,
          cipc_annual_return_submitted: true,
          cipc_annual_return_submitted_at: '2026-05-01T10:00:00.000Z',
        }],
      },
      { match: /FROM afs_sections/, rows: [] },
    ]);

    const guide = await generateCipcFilingGuide('co-1', 'doc-1');
    const item = guide.documentsReady.find(d => d.label === 'CIPC annual return submitted');

    expect(item).toBeDefined();
    expect(item!.ready).toBe(true);
    expect(item!.detail).toContain('2026-05-01');
  });

  it('takes the year end from the registry year, not from the declared start month', async () => {
    // A 14-month transition year ending 28 February 2027, not a twelve-month cut.
    requireFiscalYear.mockResolvedValue({ fiscalYear: 2027, startDate: '2026-01-01', endDate: '2027-02-28' });
    routeSql([
      { match: /FROM afs_documents/, rows: [{ ...BASE_DOC_ROW, fiscal_year: 2027, cipc_annual_return_submitted: false, cipc_annual_return_submitted_at: null }] },
      { match: /FROM afs_sections/, rows: [] },
    ]);

    const guide = await generateCipcFilingGuide('co-1', 'doc-1');

    expect(requireFiscalYear).toHaveBeenCalledWith('co-1', 2027);
    expect(guide.yearEnd).toBe('2027-02-28');
  });
});

describe('generateCipcFilingGuide — the filing deadline is the end of the sixth month after the year end (#2032)', () => {
  beforeEach(() => {
    sqlMock.mockReset();
    computePisScoreForDocument.mockReset();
    computePisScoreForDocument.mockResolvedValue({ total: 10, requiredAudit: 'voluntary', requiredCipcFiling: 'fas_only', dataUnavailable: [] });
    routeSql([
      { match: /FROM afs_documents/, rows: [{ ...BASE_DOC_ROW, cipc_annual_return_submitted: false, cipc_annual_return_submitted_at: null }] },
      { match: /FROM afs_sections/, rows: [] },
    ]);
  });

  it.each([
    ['2026-08-31', '2027-02-28'], // setMonth(+6) read 3 March
    ['2027-08-31', '2028-02-29'],
    ['2026-12-31', '2027-06-30'], // read 1 July
    ['2027-02-28', '2027-08-31'], // read 28 August, three days early
    ['2028-02-29', '2028-08-31'],
    ['2026-03-31', '2026-09-30'], // read 1 October
    ['2026-06-30', '2026-12-31'], // read 30 December, a day early
    ['2026-09-30', '2027-03-31'], // read 30 March
    ['2028-02-28', '2028-08-31'], // a leap year's 28 February is not its month end; the month is what counts
    ['2099-08-31', '2100-02-28'], // 2100 is not a leap year
  ])('year end %s is due %s', async (endDate, due) => {
    requireFiscalYear.mockReset().mockResolvedValue({ fiscalYear: 2025, startDate: '2025-01-01', endDate });
    expect((await generateCipcFilingGuide('co-1', 'doc-1')).filingDeadline).toBe(due);
  });
});
