/**
 * K-078 RED — the learning counter counts the rule agreeing with itself.
 *
 * pages/api/accounting/capture/[id]/post.ts asks autoPublishGateService.decide()
 * for the supplier rule, then feeds that same rule's own defaults straight back
 * into recordCoding:
 *
 *   glAccountId: codingRule?.defaultGlAccountId ?? null
 *   postedBy:    `human:${userId}`
 *
 * recordCoding compares entry.glAccountId to rule.defaultGlAccountId, so the
 * comparison is the rule against itself: glMatches is unconditionally true and
 * learned_sample_count climbs on every posting. Five postings through that
 * route flip auto_publish on without a human ever having chosen a GL account.
 * After that the gate returns auto_publish and invoices post as 'approved'
 * unreviewed — a rule promoted entirely on its own output.
 *
 * CodingEntry.postedBy already documents a 'rule:<id>' provenance that nothing
 * writes and nothing reads. These tests pin the contract that provenance must
 * carry: only a coding a human actually supplied may advance the counter.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { sqlMock } = vi.hoisted(() => ({
  sqlMock: Object.assign(vi.fn(), { unsafe: vi.fn().mockReturnValue('') }),
}));

vi.mock('@/lib/neon', () => ({ sql: sqlMock }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { recordCoding, type CodingEntry } from '@/modules/accounting/services/capture/supplierRulesService';

const COMPANY_ID = 'aaaaaaaa-0000-0000-0000-000000000001';
const SUPPLIER_ID = 'bbbbbbbb-0000-0000-0000-000000000002';
const RULE_ID = 'rr000000-0000-0000-0000-000000000001';
const GL_ID = 'dddddddd-0000-0000-0000-000000000004';
const USER_ID = 'cccccccc-0000-0000-0000-000000000003';

function ruleRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: RULE_ID,
    company_id: COMPANY_ID,
    supplier_id: SUPPLIER_ID,
    default_gl_account_id: GL_ID,
    default_vat_code: 'S',
    default_cost_centre_id: null,
    default_project_id: null,
    auto_publish: false,
    auto_publish_max_amount: null,
    auto_publish_min_confidence: 0.95,
    require_po_match: false,
    learned_sample_count: 4,
    learned_from_last_correction_at: null,
    updated_by: USER_ID,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** Exactly what capture/[id]/post.ts builds from the rule the gate handed it. */
function echoOfTheRule(postedBy: string): CodingEntry {
  return {
    supplierId: SUPPLIER_ID,
    supplierInvoiceId: 'ffffffff-0000-0000-0000-000000000009',
    glAccountId: GL_ID,       // === rule.defaultGlAccountId
    vatCode: 'S',             // === rule.defaultVatCode
    costCentreId: null,
    projectId: null,
    postedBy,
  };
}

function primeRule(row: Record<string, unknown>): void {
  vi.mocked(sqlMock).mockResolvedValueOnce([] as never);        // INSERT history
  vi.mocked(sqlMock).mockResolvedValueOnce([row] as never);     // getRule
  vi.mocked(sqlMock).mockResolvedValueOnce([] as never);        // UPDATE
}

// resetAllMocks, not clearAllMocks: clearAllMocks leaves an unconsumed
// mockResolvedValueOnce queued, and a rule-sourced coding deliberately issues
// no UPDATE — the spare would then shift the next test's call sequence.
beforeEach(() => { vi.resetAllMocks(); });

describe('recordCoding — a rule may not promote itself', () => {
  it('does not promote when the coding is the rule\'s own default played back', async () => {
    primeRule(ruleRow({ learned_sample_count: 4, auto_publish: false }));

    const result = await recordCoding(COMPANY_ID, echoOfTheRule(`rule:${RULE_ID}`));

    expect(result.promoted).toBe(false);
  });

  it('does not advance the counter on a rule-sourced coding', async () => {
    primeRule(ruleRow({ learned_sample_count: 2, auto_publish: false }));

    const result = await recordCoding(COMPANY_ID, echoOfTheRule(`rule:${RULE_ID}`));

    expect(result.sampleCount).toBe(2);
  });

  it('never writes auto_publish = true off a rule-sourced coding', async () => {
    primeRule(ruleRow({ learned_sample_count: 4, auto_publish: false }));

    await recordCoding(COMPANY_ID, echoOfTheRule(`rule:${RULE_ID}`));

    const promotedInSql = vi.mocked(sqlMock).mock.calls.some((c) => {
      const q = String((c[0] as TemplateStringsArray).join('?'));
      return q.includes('auto_publish') && q.includes('UPDATE supplier_coding_rules');
    }) && vi.mocked(sqlMock).mock.calls.some((c) => (c as unknown[]).includes(true));
    expect(promotedInSql).toBe(false);
  });

  it('still records the history row, stamped with the rule provenance', async () => {
    primeRule(ruleRow({ learned_sample_count: 4, auto_publish: false }));

    await recordCoding(COMPANY_ID, echoOfTheRule(`rule:${RULE_ID}`));

    const insert = vi.mocked(sqlMock).mock.calls[0]!;
    expect(String((insert[0] as TemplateStringsArray).join('?')))
      .toContain('INSERT INTO supplier_coding_history');
    expect(insert.slice(1)).toContain(`rule:${RULE_ID}`);
  });

  it('does not advance the counter on an AI-sourced coding that matches', async () => {
    primeRule(ruleRow({ learned_sample_count: 4, auto_publish: false }));

    const result = await recordCoding(COMPANY_ID, echoOfTheRule('ai:invoice-pipeline'));

    expect(result).toEqual({ promoted: false, sampleCount: 4 });
  });

  it('leaves an already-promoted rule alone on a rule-sourced coding', async () => {
    primeRule(ruleRow({ learned_sample_count: 9, auto_publish: true }));

    const result = await recordCoding(COMPANY_ID, echoOfTheRule(`rule:${RULE_ID}`));

    expect(result).toEqual({ promoted: false, sampleCount: 9 });
    const updated = vi.mocked(sqlMock).mock.calls.some((c) =>
      String((c[0] as TemplateStringsArray).join('?')).includes('UPDATE supplier_coding_rules'));
    expect(updated).toBe(false);
  });

  it('counts a human coding below the threshold without promoting', async () => {
    primeRule(ruleRow({ learned_sample_count: 2, auto_publish: false }));

    const result = await recordCoding(COMPANY_ID, echoOfTheRule(`human:${USER_ID}`));

    expect(result).toEqual({ promoted: false, sampleCount: 3 });
  });

  it('scopes the promoting UPDATE to the acting company and supplier', async () => {
    primeRule(ruleRow({ learned_sample_count: 4, auto_publish: false }));

    await recordCoding(COMPANY_ID, echoOfTheRule(`human:${USER_ID}`));

    const update = vi.mocked(sqlMock).mock.calls.find((c) =>
      String((c[0] as TemplateStringsArray).join('?')).includes('UPDATE supplier_coding_rules'))!;
    expect(update.slice(1)).toContain(COMPANY_ID);
    expect(update.slice(1)).toContain(SUPPLIER_ID);
  });

  it('still promotes on a genuine human coding at the threshold', async () => {
    primeRule(ruleRow({ learned_sample_count: 4, auto_publish: false }));

    const result = await recordCoding(COMPANY_ID, echoOfTheRule(`human:${USER_ID}`));

    expect(result).toEqual({ promoted: true, sampleCount: 5 });
  });
});
