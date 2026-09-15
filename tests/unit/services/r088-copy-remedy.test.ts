/**
 * R-088 round 2: the copy refusal names an undo that EXISTS for the state the
 * original's output is in. "Reverse or cancel" was said of a draft journal,
 * which cannot be reversed; a paid invoice cannot be cancelled; an approved
 * expense claim has no path that hands its document back.
 */
import { describe, expect, it } from 'vitest';
import { copyRemedy } from '@/modules/accounting/services/capture/captureContentCopy';

const none = { journals: [], invoices: [], claims: [] };

describe('R-088 copyRemedy', () => {
  it.each([
    ['a draft journal', { ...none, journals: ['draft'] }, /confirm or reject the original/, /reverse/i],
    ['a posted journal', { ...none, journals: ['posted'] }, /reverse the original's journal/, /confirm or reject/],
    ['an approved invoice', { ...none, invoices: ['approved'] }, /cancel the original's supplier invoice/, /credit/],
    // A credit note releases nothing, and cancel refuses a paid invoice: the
    // payment has to be voided first (round-2 MEDIUM-1).
    ['a paid invoice', { ...none, invoices: ['paid'] }, /void the payment on the original's supplier invoice, then cancel/, /credit/],
    ['a partially paid invoice', { ...none, invoices: ['partially_paid'] }, /void the payment/, /credit/],
    ['a submitted claim', { ...none, claims: ['submitted'] }, /reject or cancel the original's expense claim/, /nothing hands/],
    ['an approved claim', { ...none, claims: ['approved'] }, /nothing hands its document back/, /to post it instead/],
    ['a claim with no live output', none, /release it/, /reverse/i],
  ] as const)('%s', (_label, outputs, says, neverSays) => {
    const sentence = copyRemedy(outputs);
    expect(sentence).toMatch(says);
    expect(sentence).not.toMatch(neverSays);
    expect(sentence).toMatch(/^Discard this copy/);
  });

  it('names every undo when the original produced more than one live row', () => {
    const sentence = copyRemedy({ journals: ['posted'], invoices: ['draft'], claims: [] });
    expect(sentence).toMatch(/reverse the original's journal; cancel the original's supplier invoice/);
  });
});
