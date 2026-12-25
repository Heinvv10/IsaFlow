import { describe, it, expect, vi } from 'vitest';

// Stub out the JSX-heavy toast util so this .ts test file never has to
// transform src/utils/toast.tsx. We only test the pure buildApplyToast
// logic; the notify wiring is exercised by the e2e flow.
vi.mock('@/utils/toast', () => ({
  notify: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), loading: vi.fn(), dismiss: vi.fn(), promise: vi.fn() },
}));

import { buildApplyToast } from '@/components/accounting/bank-rules/applyToast';

describe('buildApplyToast', () => {
  it('a rule on a header account warns and says how to fix it, even when other lines applied', () => {
    const r = buildApplyToast({ applied: 7, autoPostSkippedHeaderAccount: 3 });
    expect(r.kind).toBe('warn');
    expect(r.message).toBe("7 categorised · 3 skipped (the rule's account is a header with sub-accounts — point the rule at one of them)");
  });

  it('a rule with an unknown VAT code is reported and warns even when other lines applied (it recurs until edited)', () => {
    const r = buildApplyToast({ applied: 5, autoPostSkippedUnknownVatCode: 2 });
    expect(r.message).toBe("5 categorised · 2 skipped (the rule's VAT code is not one IsaFlow knows — edit the rule's VAT code)");
    expect(r.kind).toBe('warn');
  });

  it('a refund larger than the contact\'s credit is reported (it recurs until someone allocates it), and turns the toast amber when nothing applied', () => {
    const r = buildApplyToast({ applied: 0, autoPostSkippedRefundCeiling: 2 });
    expect(r.message).toMatch(/2 skipped \(a refund larger than the contact's credit — allocate it by hand\)/);
    expect(r.kind).toBe('warn');
  });

  it('a rule whose contact is not in this company is reported per rule and turns the toast amber even when lines applied', () => {
    const r = buildApplyToast({ applied: 4, autoPostRulesSkippedForeignContact: 1 });
    expect(r.message).toBe('4 categorised · 1 auto-post rule skipped (its supplier or customer is not in this company — set it again)');
    expect(r.kind).toBe('warn');
  });

  it('plain success — applied with no skips', () => {
    const r = buildApplyToast({ applied: 50 });
    expect(r.kind).toBe('success');
    expect(r.message).toBe('50 categorised');
  });

  it('zero applied with no skips → still success (a clean no-op)', () => {
    const r = buildApplyToast({ applied: 0 });
    expect(r.kind).toBe('success');
    expect(r.message).toBe('0 categorised');
  });

  it('applied + closed-period skips → success tone (closed period is informational)', () => {
    const r = buildApplyToast({ applied: 100, autoPostSkippedClosedPeriod: 20 });
    expect(r.kind).toBe('success');
    expect(r.message).toBe('100 categorised · 20 skipped (closed period)');
  });

  it('applied + bank-not-GL-linked → warn tone (silent drop)', () => {
    const r = buildApplyToast({ applied: 5, autoPostRulesSkippedNoBankGl: 3 });
    expect(r.kind).toBe('warn');
    expect(r.message).toBe('5 categorised · 3 auto-post rules skipped (bank not GL-linked)');
  });

  it('reports transactions raced by another request', () => {
    // The applyRules run left these alone rather than posting a second journal
    // over someone else's allocation. Silent, it reads as "rules aren't working".
    const r = buildApplyToast({ applied: 10, autoPostSkippedRaced: 2 });
    expect(r.message).toBe('10 categorised · 2 skipped — allocated by another request');
    expect(r.kind).toBe('success');
  });

  it('reports transactions whose row lock timed out', () => {
    const r = buildApplyToast({ applied: 10, autoPostSkippedLocked: 3 });
    expect(r.message).toBe('10 categorised · 3 skipped — locked by another request, retry');
  });

  it('reports a rule that hit the 500-transaction cap', () => {
    const r = buildApplyToast({ applied: 500, autoPostTruncatedRules: 1 });
    expect(r.message).toBe('500 categorised · 1 rule hit the 500-transaction cap — run again');
  });

  it('warns when nothing applied and everything raced', () => {
    // Zero applied with collateral skips is the misleading case the tone exists for.
    const r = buildApplyToast({ applied: 0, autoPostSkippedRaced: 4 });
    expect(r.kind).toBe('warn');
  });

  it('singular: 1 auto-post rule skipped → "rule" not "rules"', () => {
    const r = buildApplyToast({ applied: 5, autoPostRulesSkippedNoBankGl: 1 });
    expect(r.message).toBe('5 categorised · 1 auto-post rule skipped (bank not GL-linked)');
  });

  it('zero applied with closed-period skips → warn tone (no-op with collateral skips is misleading)', () => {
    const r = buildApplyToast({ applied: 0, autoPostSkippedClosedPeriod: 200 });
    expect(r.kind).toBe('warn');
  });

  it('applied + no-period skips → success tone with distinct suffix', () => {
    const r = buildApplyToast({ applied: 45, autoPostSkippedNoPeriod: 684 });
    expect(r.kind).toBe('success');
    expect(r.message).toBe('45 categorised · 684 skipped (no fiscal period)');
  });

  it('zero applied with no-period skips → warn tone (silent drop, fiscal year missing)', () => {
    const r = buildApplyToast({ applied: 0, autoPostSkippedNoPeriod: 684 });
    expect(r.kind).toBe('warn');
  });

  it('closed and no-period skips coexist → both suffixes shown in stable order', () => {
    const r = buildApplyToast({
      applied: 12,
      autoPostSkippedClosedPeriod: 3,
      autoPostSkippedNoPeriod: 9,
    });
    expect(r.message).toBe('12 categorised · 3 skipped (closed period) · 9 skipped (no fiscal period)');
  });

  it('all four signals at once', () => {
    const r = buildApplyToast({
      applied: 729,
      autoPostSkippedClosedPeriod: 151,
      autoPostSkippedNoPeriod: 50,
      autoPostRulesSkippedNoBankGl: 0,
    });
    expect(r.kind).toBe('success');
    expect(r.message).toBe('729 categorised · 151 skipped (closed period) · 50 skipped (no fiscal period)');
  });

  it('undefined inputs default to zero, no skip suffixes shown', () => {
    const r = buildApplyToast({});
    expect(r.kind).toBe('success');
    expect(r.message).toBe('0 categorised');
  });
});

describe('buildApplyToast — WP2 row 5 transfer and approval skips', () => {
  it('a rule onto the swept bank itself warns even when lines applied (it recurs until the rule is repointed)', () => {
    const r = buildApplyToast({ applied: 3, autoPostSkippedOwnBankContra: 2 });
    expect(r.message).toBe("3 categorised · 2 skipped (the rule's account is this bank account itself — point it at the other bank)");
    expect(r.kind).toBe('warn');
  });

  it('a transfer already in the ledger is named; success when other lines applied, amber when nothing did', () => {
    const some = buildApplyToast({ applied: 2, autoPostSkippedDuplicateTransfer: 1 });
    expect(some.message).toBe('2 categorised · 1 skipped (the transfer is already in the ledger — match the line to it)');
    expect(some.kind).toBe('success');
    expect(buildApplyToast({ applied: 0, autoPostSkippedDuplicateTransfer: 1 }).kind).toBe('warn');
  });

  it('a line an approval rule or the importer control holds is named and warns even when lines applied', () => {
    const r = buildApplyToast({ applied: 4, autoPostSkippedApprovalRequired: 2 });
    expect(r.message).toBe('4 categorised · 2 skipped (an approval rule holds it, or you imported the statement — '
      + 'allocate it by hand or have another member run the rules)');
    expect(r.kind).toBe('warn');
  });
});

describe('supplier rules on a merged-away supplier (#1882 fix-verify M1)', () => {
  it('names each rule, its supplier and the survivor to re-point it to, and warns', async () => {
    const { buildApplyToast, mergedRuleSentences } = await import('@/components/accounting/bank-rules/applyToast');
    const rules = [
      { ruleName: 'Telkom debit', supplierName: 'Telkom SA', merged: true, survivorName: 'Telkom SA (merged)', lines: 2 },
      { ruleName: 'Old vendor', supplierName: 'Gone CC', merged: false, survivorName: null, lines: 1 },
    ];
    expect(mergedRuleSentences(rules)).toEqual([
      '2 skipped (rule "Telkom debit" names Telkom SA, which was merged into Telkom SA (merged) — edit the rule to name Telkom SA (merged))',
      '1 skipped (rule "Old vendor" names Gone CC, which was deleted — edit the rule to name a live supplier)',
    ]);
    const t = buildApplyToast({ applied: 5, autoPostSkippedSupplierMerged: 3, autoPostSupplierMergedRules: rules });
    expect(t.kind).toBe('warn');
    expect(t.message).toContain('edit the rule to name Telkom SA (merged)');
    expect(t.message).not.toContain('allocated by another request');
  });
});

describe('the merged-rule banner heading, by cause (#1882 L-d)', () => {
  it('says merged, deleted, or both', async () => {
    const { mergedRuleHeading } = await import('@/components/accounting/bank-rules/applyToast');
    const merged = { ruleName: 'a', supplierName: 'A', merged: true, survivorName: 'B', lines: 2 };
    const deleted = { ruleName: 'c', supplierName: 'C', merged: false, survivorName: null, lines: 1 };
    expect(mergedRuleHeading([merged], 2)).toBe('2 transactions were skipped — the rule names a supplier that was merged into another.');
    expect(mergedRuleHeading([deleted], 1)).toBe('1 transaction was skipped — the rule names a supplier that was deleted.');
    expect(mergedRuleHeading([merged, deleted], 3)).toBe('3 transactions were skipped — the rule names a supplier that was merged into another or deleted.');
    // Merged by merged_into_id even when the survivor's name cannot be read (L2): not "deleted".
    const nameless = { ruleName: 'd', supplierName: 'D', merged: true, survivorName: null, lines: 1 };
    expect(mergedRuleHeading([nameless], 1)).toBe('1 transaction was skipped — the rule names a supplier that was merged into another.');
    const { mergedRuleSentences } = await import('@/components/accounting/bank-rules/applyToast');
    expect(mergedRuleSentences([nameless])[0]).toContain('which was merged into another supplier');
  });

  it('a rule created with its run capped says what is left', async () => {
    const { reportCreated } = await import('@/components/accounting/bank-rules/applyToast');
    expect(reportCreated('Rule created', { applied: 100, autoPostLeftForNextRun: 34 })).toMatchObject({ applied: 100, autoPostLeftForNextRun: 34 });
  });
  it('says how many lines the run left for the next one', () => {
    const r = buildApplyToast({ applied: 100, autoPostLeftForNextRun: 34 });
    expect(r).toEqual({ kind: 'success', message: '100 categorised · 34 lines left — run the rules again' });
  });
});
