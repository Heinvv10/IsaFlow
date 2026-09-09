/**
 * K-067 — every fixed-width EFT field rejects an over-long value.
 *
 * One test per field the builders write, plus the adjacent cases: a value that
 * exactly fills the field still passes, the narrower FNB/ABSA/Nedbank reference
 * is enforced against its own width, Capitec (comma-delimited, no fixed widths)
 * is not constrained, and a malformed account number is refused outright.
 */
import { describe, it, expect } from 'vitest';
import {
  EFTFieldOverflowError,
  formatEFTAmount,
  padLeft,
  padRight,
  validateEFTBatch,
  generateStandardBankACB,
  generateFNBEFT,
  generateABSAEFT,
  generateNedbankEFT,
  generateCapitecEFT,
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

function payment(over: Partial<EFTPayment> = {}): EFTPayment {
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

describe('K-067 padLeft / padRight reject rather than truncate', () => {
  it('padLeft still zero-pads a value that fits', () => {
    expect(padLeft('123', 10)).toBe('0000000123');
    expect(padLeft('1234567890', 10)).toBe('1234567890');
  });

  it('padLeft throws a named error naming the field and the width', () => {
    try {
      padLeft('12345678901', 10, 'Payment account number');
      throw new Error('expected padLeft to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(EFTFieldOverflowError);
      const overflow = err as EFTFieldOverflowError;
      expect(overflow.field).toBe('Payment account number');
      expect(overflow.maxLength).toBe(10);
      expect(overflow.value).toBe('12345678901');
    }
  });

  it('padRight still space-pads a value that fits, and throws when it does not', () => {
    expect(padRight('AB', 5)).toBe('AB   ');
    expect(padRight('ABCDE', 5)).toBe('ABCDE');
    expect(() => padRight('ABCDEF', 5, 'Payment name')).toThrow(EFTFieldOverflowError);
  });
});

describe('K-067 validateEFTBatch rejects every over-long field', () => {
  const cases: Array<[string, EFTBatchHeader, EFTPayment[], string]> = [
    ['beneficiary branch code (6)', header, [payment({ beneficiaryBranchCode: '0510011' })], 'Payment 1: Branch code'],
    ['beneficiary account number (11)', header, [payment({ beneficiaryAccountNumber: '123456789012' })], 'Payment 1: Account number'],
    ['beneficiary name (30)', header, [payment({ beneficiaryName: 'N'.repeat(31) })], 'Payment 1: Name'],
    ['payment reference (20)', header, [payment({ reference: 'R'.repeat(21) })], 'Payment 1: Reference'],
    ['payment amount (11)', header, [payment({ amount: 1_000_000_000 })], 'Payment 1: Amount'],
    ['batch branch code (6)', { ...header, branchCode: '0510011' }, [payment()], 'Batch Branch code'],
    ['batch account number (11)', { ...header, bankAccountNumber: '123456789012' }, [payment()], 'Batch Account number'],
    ['batch company name (30)', { ...header, companyName: 'C'.repeat(31) }, [payment()], 'Batch Name'],
    ['batch reference (20)', { ...header, batchReference: 'B'.repeat(21) }, [payment()], 'Batch Reference'],
  ];

  for (const [label, h, payments, expected] of cases) {
    it(`rejects an over-long ${label}`, () => {
      const result = validateEFTBatch(h, payments);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.startsWith(expected))).toBe(true);
    });
  }

  it('accepts values that exactly fill every field', () => {
    const result = validateEFTBatch(
      { ...header, bankAccountNumber: '12345678901', branchCode: '051001', companyName: 'C'.repeat(30), batchReference: 'B'.repeat(20) },
      [payment({ beneficiaryName: 'N'.repeat(30), reference: 'R'.repeat(20), amount: 99_999_999.99 })]
    );
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(formatEFTAmount(99_999_999.99)).toHaveLength(10);
  });

  it('rejects a batch total that overflows the 12-digit trailer', () => {
    const payments = Array.from({ length: 200 }, () => payment({ amount: 99_999_999.99 }));
    const result = validateEFTBatch(header, payments);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('Batch total exceeds 12 digits');
  });

  it('rejects a malformed beneficiary branch code even when it fits', () => {
    const result = validateEFTBatch(header, [payment({ beneficiaryBranchCode: '05100' })]);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('Payment 1: Branch code must be exactly 6 digits');
  });

  it('enforces the narrower FNB/ABSA/Nedbank reference width only for those formats', () => {
    const wide = [payment({ reference: 'R'.repeat(20) })];
    expect(validateEFTBatch(header, wide, 'standard_bank').valid).toBe(true);
    for (const bank of ['fnb', 'absa', 'nedbank'] as const) {
      const result = validateEFTBatch(header, wide, bank);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Payment 1: Reference exceeds 12 characters (20)');
    }
  });

  it('does not constrain Capitec, which is comma-delimited', () => {
    const result = validateEFTBatch(header, [payment({ reference: 'R'.repeat(40), beneficiaryName: 'N'.repeat(40) })], 'capitec');
    expect(result.valid).toBe(true);
    expect(generateCapitecEFT(header, [payment({ reference: 'R'.repeat(40) })])).toContain('R'.repeat(40));
  });
});

describe('K-067 every fixed-width generator refuses an over-long value', () => {
  const generators = [
    ['standard_bank', generateStandardBankACB],
    ['fnb', generateFNBEFT],
    ['absa', generateABSAEFT],
    ['nedbank', generateNedbankEFT],
  ] as const;

  for (const [name, generate] of generators) {
    it(`${name} throws on an over-long beneficiary account number`, () => {
      expect(() => generate(header, [payment({ beneficiaryAccountNumber: '9876543210123' })])).toThrow(EFTFieldOverflowError);
    });

    it(`${name} throws on an amount wider than the 11-digit field`, () => {
      expect(() => generate(header, [payment({ amount: 1_000_000_000 })])).toThrow(EFTFieldOverflowError);
    });
  }
});
