/**
 * EFT fixed-width field formatting and length limits.
 * Pure — no database dependencies.
 *
 * A bank file field is fixed width. A value that does not fit CANNOT be
 * written: silently keeping part of it pays a different account, or a
 * different amount, than the one that was approved. Every builder therefore
 * rejects an over-long value with `EFTFieldOverflowError`, and
 * `validateEFTBatch` reports the same conditions as batch errors so the caller
 * fails the export instead of emitting a wrong file.
 */

export class EFTFieldOverflowError extends Error {
  constructor(
    public readonly field: string,
    public readonly value: string,
    public readonly maxLength: number
  ) {
    super(`EFT field "${field}" exceeds ${maxLength} characters: "${value}" (${value.length})`);
    this.name = 'EFTFieldOverflowError';
  }
}

export function formatEFTAmount(amount: number): string {
  return String(Math.round(amount * 100));
}

export function padRight(str: string, length: number, field = 'value'): string {
  if (str.length > length) throw new EFTFieldOverflowError(field, str, length);
  return str.padEnd(length, ' ');
}

export function padLeft(str: string, length: number, field = 'value'): string {
  const s = String(str);
  if (s.length > length) throw new EFTFieldOverflowError(field, s, length);
  return s.padStart(length, '0');
}

// ═══════════════════════════════════════════════════════════════════════════
// PER-FORMAT FIELD WIDTHS
// ═══════════════════════════════════════════════════════════════════════════

export type EFTBankFormat = 'standard_bank' | 'fnb' | 'absa' | 'nedbank' | 'capitec';

export interface EFTFieldWidths {
  branchCode: number;
  accountNumber: number;
  amount: number;
  name: number;
  reference: number;
  paymentCount: number;
  batchTotal: number;
}

const WIDE_REFERENCE: EFTFieldWidths = {
  branchCode: 6, accountNumber: 11, amount: 11, name: 30,
  reference: 20, paymentCount: 6, batchTotal: 12,
};
const NARROW_REFERENCE: EFTFieldWidths = { ...WIDE_REFERENCE, reference: 12 };

/** Capitec is comma-delimited — it has no fixed-width fields to overflow. */
const WIDTHS_BY_BANK: Record<EFTBankFormat, EFTFieldWidths | null> = {
  standard_bank: WIDE_REFERENCE,
  fnb: NARROW_REFERENCE,
  absa: NARROW_REFERENCE,
  nedbank: NARROW_REFERENCE,
  capitec: null,
};

/** Widths to validate against. With no bank named, the widest shared limits. */
export function eftFieldWidths(bank?: EFTBankFormat): EFTFieldWidths | null {
  return bank ? WIDTHS_BY_BANK[bank] : WIDE_REFERENCE;
}

function tooLong(label: string, value: string, max: number): string | null {
  return value.length > max ? `${label} exceeds ${max} characters (${value.length})` : null;
}

export interface EFTLengthCandidate {
  branchCode: string;
  accountNumber: string;
  name: string;
  reference: string;
  amount?: number;
}

/** Length errors for one header or payment, empty when every field fits. */
export function eftLengthErrors(
  prefix: string,
  fields: EFTLengthCandidate,
  bank?: EFTBankFormat
): string[] {
  const widths = eftFieldWidths(bank);
  if (!widths) return [];
  const checks = [
    tooLong(`${prefix}Branch code`, fields.branchCode, widths.branchCode),
    tooLong(`${prefix}Account number`, fields.accountNumber, widths.accountNumber),
    tooLong(`${prefix}Name`, fields.name, widths.name),
    tooLong(`${prefix}Reference`, fields.reference, widths.reference),
    fields.amount === undefined
      ? null
      : tooLong(`${prefix}Amount`, formatEFTAmount(fields.amount), widths.amount),
  ];
  return checks.filter((e): e is string => e !== null);
}
