/**
 * R-077: the not-yet-read refusal, as a table.
 *
 * `captured_documents.extracted_data` is `JSONB DEFAULT '{}'`, so the column a
 * route tested with `!extracted_data` was truthy before anybody had read the
 * document, and post-expense booked a claim from it. `hasExtractedTotal` is the
 * one predicate every posting route now asks, through `refusalForPosting`.
 */
import { describe, expect, it } from 'vitest';
import {
  CAPTURED_DOCUMENT_REFUSAL_MESSAGE,
  CapturedDocumentAlreadyPostedError,
  hasExtractedTotal,
  refusalForPosting,
} from '@/modules/accounting/services/capture/captureRowLock';

describe('R-077 hasExtractedTotal', () => {
  it.each([
    ['the empty default', {}, false],
    ['a null column', null, false],
    ['a missing key (a caller that forgot to pass it)', undefined, false],
    ['a JSON array', [{ totalAmount: 1150 }], false],
    ['a reading with no total', { vendorName: 'Waltons', totalAmount: null }, false],
    ['a total the reader left as text', { totalAmount: '1150.00' }, false],
    ['a total of zero — validation, not extraction, refuses it', { totalAmount: 0 }, true],
    ['a read total', { totalAmount: 1150, vendorName: 'Waltons' }, true],
  ] as const)('%s → %s', (_label, extracted, expected) => {
    expect(hasExtractedTotal(extracted)).toBe(expected);
  });
});

describe('R-077 refusalForPosting orders its reasons', () => {
  it('refuses an unread, unclaimed, unrejected document as not extracted', () => {
    expect(refusalForPosting({ status: 'pending', posted_at: null, extracted_data: {} })).toBe('not_extracted');
    expect(refusalForPosting({ status: 'pending', posted_at: null })).toBe('not_extracted');
  });

  it('still says "already posted" or "rejected" first — those are the truer facts', () => {
    expect(refusalForPosting({ status: 'pending', posted_at: new Date(), extracted_data: {} }))
      .toBe('already_posted');
    expect(refusalForPosting({ status: 'rejected', posted_at: null, extracted_data: {} })).toBe('rejected');
  });

  it('admits a read document', () => {
    expect(refusalForPosting({ status: 'reviewed', posted_at: null, extracted_data: { totalAmount: 115 } }))
      .toBeNull();
  });

  it('tells the operator the document has not been read, not that it was posted', () => {
    expect(CAPTURED_DOCUMENT_REFUSAL_MESSAGE.not_extracted).toMatch(/not been extracted/i);
    expect(CAPTURED_DOCUMENT_REFUSAL_MESSAGE.not_extracted).not.toMatch(/already posted/i);
    const err = new CapturedDocumentAlreadyPostedError('not_extracted');
    expect(err.refusal).toBe('not_extracted');
    expect(err.message).toBe(CAPTURED_DOCUMENT_REFUSAL_MESSAGE.not_extracted);
  });

  it('carries a copy refusal\'s own sentence through the thrown error', () => {
    const err = new CapturedDocumentAlreadyPostedError({
      reason: 'duplicate_content', message: 'copy of captured document X', originalDocumentId: 'X',
    });
    expect(err.refusal).toBe('duplicate_content');
    expect(err.message).toBe('copy of captured document X');
  });
});
