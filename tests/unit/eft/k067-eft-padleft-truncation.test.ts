/**
 * K-067 — RED. `padLeft` (eftService.ts:45-48 on origin/master) truncates a
 * value longer than the field instead of rejecting it:
 *
 *   return s.length > length ? s.substring(s.length - length) : s.padStart(length, '0');
 *
 * `substring(s.length - length)` keeps the LAST `length` characters, so an
 * over-long amount or account number is silently written to the bank file as a
 * DIFFERENT number. Nothing upstream stops it: `validateEFTBatch`
 * (eftService.ts:75) never calls `validateBankAccount`, and neither function
 * checks any field length.
 *
 * A fixed build rejects the batch (or throws) rather than emitting a file whose
 * amount is not the amount that was approved.
 */
import { describe, it, expect } from 'vitest';
import {
  EFTFieldOverflowError,
  padLeft,
  formatEFTAmount,
  validateEFTBatch,
  generateStandardBankACB,
  type EFTBatchHeader,
  type EFTPayment,
} from '@/modules/accounting/services/ap/eftService';

const header: EFTBatchHeader = {
  companyName: 'K067 Co',
  bankAccountNumber: '12345678901',
  branchCode: '051001',
  accountType: 'current',
  batchReference: 'K067',
  actionDate: '2026-06-30',
};

function payment(over: Partial<EFTPayment>): EFTPayment {
  return {
    beneficiaryName: 'K067 Beneficiary',
    beneficiaryAccountNumber: '12345678901',
    beneficiaryBranchCode: '051001',
    beneficiaryAccountType: 'current',
    amount: 100,
    reference: 'K067-REF',
    ...over,
  };
}

describe('K-067 EFT builders truncate over-long values instead of rejecting them', () => {
  it('does not silently change an over-long amount into a different number', () => {
    // R1,000,000,000.00 = 100000000000 cents — 12 digits into an 11-digit field.
    const amount = 1_000_000_000;
    const cents = formatEFTAmount(amount);
    expect(cents).toBe('100000000000');

    // On origin/master the last 11 characters were kept, so a billion rand
    // became zero. A fixed build refuses to write the field at all.
    expect(() => padLeft(cents, 11)).toThrow(EFTFieldOverflowError);

    // A fixed build must refuse the batch rather than emit that field.
    const validation = validateEFTBatch(header, [payment({ amount })]);
    expect(validation.valid).toBe(false);
  });

  it('does not silently pay a different account number', () => {
    // 13 digits into the 11-digit beneficiary account field.
    const account = '9876543210123';
    expect(() => padLeft(account, 11)).toThrow(EFTFieldOverflowError);

    const validation = validateEFTBatch(header, [payment({ beneficiaryAccountNumber: account })]);
    // THE CLAIM: nothing rejects it, and the file names an account nobody approved.
    expect(validation.valid).toBe(false);
  });

  it('the generated Standard Bank file carries the truncated figures', () => {
    // On origin/master this emitted a file whose T record read
    // ...76543210123...00000000000 — a different account, and zero rand.
    expect(() => generateStandardBankACB(header, [
      payment({ amount: 1_000_000_000, beneficiaryAccountNumber: '9876543210123' }),
    ])).toThrow(EFTFieldOverflowError);
  });
});
