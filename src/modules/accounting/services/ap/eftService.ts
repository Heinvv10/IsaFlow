/**
 * EFT File Generation Service — South African Bank Formats
 * Generates payment files for: Standard Bank, FNB, ABSA, Nedbank, Capitec
 * Pure business logic — no database dependencies.
 */

import {
  EFTFieldOverflowError, formatEFTAmount, padLeft, padRight, type EFTBankFormat,
} from './eftFieldFormat';
import { validateBankAccount, validateEFTBatch } from './eftValidation';

export interface EFTPayment {
  beneficiaryName: string;
  beneficiaryAccountNumber: string;
  beneficiaryBranchCode: string;
  beneficiaryAccountType: 'current' | 'savings' | 'transmission';
  amount: number;
  reference: string;
  beneficiaryBank?: string;
}

export interface EFTBatchHeader {
  companyName: string;
  bankAccountNumber: string;
  branchCode: string;
  accountType: 'current' | 'savings';
  batchReference: string;
  actionDate: string; // YYYY-MM-DD
}

export interface EFTValidationResult {
  valid: boolean;
  errors: string[];
  totalAmount: number;
  paymentCount: number;
}

export { EFTFieldOverflowError, formatEFTAmount, padLeft, padRight };
export { validateBankAccount, validateEFTBatch };
export type { EFTBankFormat };

// ═══════════════════════════════════════════════════════════════════════════
// FORMATTING UTILITIES
// ═══════════════════════════════════════════════════════════════════════════

function formatEFTDate(dateStr: string): string {
  return dateStr.replace(/-/g, '').substring(2); // YYMMDD
}

function accountTypeCode(type: string): string {
  switch (type) {
    case 'current': return '1';
    case 'savings': return '2';
    case 'transmission': return '3';
    default: return '1';
  }
}

// ═════════════════════════════════════════════════════���═════════════════════
// STANDARD BANK ACB FORMAT
// ══════��═══════════════════════════════════════════════════════��════════════

export function generateStandardBankACB(header: EFTBatchHeader, payments: EFTPayment[]): string {
  const lines: string[] = [];
  const date = formatEFTDate(header.actionDate);
  const totalCents = payments.reduce((s, p) => s + Math.round(p.amount * 100), 0);

  // Header record
  lines.push(
    'H' +
    padLeft(header.branchCode, 6, 'Batch branch code') +
    padLeft(header.bankAccountNumber, 11, 'Batch account number') +
    padRight(header.companyName, 30, 'Batch name') +
    date +
    padRight(header.batchReference, 20, 'Batch reference') +
    padLeft(String(payments.length), 6, 'Batch payment count')
  );

  // Transaction records
  for (const p of payments) {
    lines.push(
      'T' +
      padLeft(p.beneficiaryBranchCode, 6, 'Payment branch code') +
      padLeft(p.beneficiaryAccountNumber, 11, 'Payment account number') +
      accountTypeCode(p.beneficiaryAccountType) +
      padLeft(formatEFTAmount(p.amount), 11, 'Payment amount') +
      padRight(p.beneficiaryName, 30, 'Payment name') +
      padRight(p.reference, 20, 'Payment reference')
    );
  }

  // Trailer record
  lines.push(
    'Z' +
    padLeft(String(payments.length), 6, 'Batch payment count') +
    padLeft(String(totalCents), 12, 'Batch total') +
    padRight('', 62, 'Batch filler')
  );

  return lines.join('\n');
}

// ═══════════════════════════════════════════════════════════════════════════
// FNB EFT FORMAT
// ═══════════════════════════════════════════════════════════���═══════════════

export function generateFNBEFT(header: EFTBatchHeader, payments: EFTPayment[]): string {
  const lines: string[] = [];
  const date = formatEFTDate(header.actionDate);
  const totalCents = payments.reduce((s, p) => s + Math.round(p.amount * 100), 0);

  // Header
  lines.push(
    'EFT' +
    padLeft(header.branchCode, 6, 'Batch branch code') +
    padLeft(header.bankAccountNumber, 11, 'Batch account number') +
    date +
    padRight(header.companyName, 30, 'Batch name') +
    padRight(header.batchReference, 12, 'Batch reference')
  );

  // Transactions
  for (const p of payments) {
    lines.push(
      'STD' +
      padLeft(p.beneficiaryBranchCode, 6, 'Payment branch code') +
      padLeft(p.beneficiaryAccountNumber, 11, 'Payment account number') +
      accountTypeCode(p.beneficiaryAccountType) +
      padLeft(formatEFTAmount(p.amount), 11, 'Payment amount') +
      padRight(p.beneficiaryName, 30, 'Payment name') +
      padRight(p.reference, 12, 'Payment reference')
    );
  }

  // Trailer
  lines.push(
    'END' +
    padLeft(String(payments.length), 6, 'Batch payment count') +
    padLeft(String(totalCents), 12, 'Batch total') +
    padRight('', 50, 'Batch filler')
  );

  return lines.join('\n');
}

// ═══════════════════════════════════════════════════════════════════════════
// ABSA EFT FORMAT
// ════════════════════════��════════════════════════════��═════════════════════

export function generateABSAEFT(header: EFTBatchHeader, payments: EFTPayment[]): string {
  const lines: string[] = [];
  const date = formatEFTDate(header.actionDate);
  const totalCents = payments.reduce((s, p) => s + Math.round(p.amount * 100), 0);

  lines.push(
    '04' + date +
    padLeft(header.branchCode, 6, 'Batch branch code') +
    padLeft(header.bankAccountNumber, 11, 'Batch account number') +
    padRight(header.companyName, 30, 'Batch name') +
    padRight(header.batchReference, 12, 'Batch reference')
  );

  for (const p of payments) {
    lines.push(
      '50' +
      padLeft(p.beneficiaryBranchCode, 6, 'Payment branch code') +
      padLeft(p.beneficiaryAccountNumber, 11, 'Payment account number') +
      accountTypeCode(p.beneficiaryAccountType) +
      padLeft(formatEFTAmount(p.amount), 11, 'Payment amount') +
      padRight(p.beneficiaryName, 30, 'Payment name') +
      padRight(p.reference, 12, 'Payment reference')
    );
  }

  lines.push(
    '92' +
    padLeft(String(payments.length), 6, 'Batch payment count') +
    padLeft(String(totalCents), 12, 'Batch total') +
    padRight('', 50, 'Batch filler')
  );

  return lines.join('\n');
}

// ═══════════════════════════════���═══════════════════════════════════════════
// NEDBANK EFT FORMAT
// ══��═══════════════════════════════════════════════════════════════���════════

export function generateNedbankEFT(header: EFTBatchHeader, payments: EFTPayment[]): string {
  const lines: string[] = [];
  const date = formatEFTDate(header.actionDate);
  const totalCents = payments.reduce((s, p) => s + Math.round(p.amount * 100), 0);

  lines.push(
    'HDR' +
    date +
    padLeft(header.branchCode, 6, 'Batch branch code') +
    padLeft(header.bankAccountNumber, 11, 'Batch account number') +
    padRight(header.companyName, 30, 'Batch name') +
    padRight(header.batchReference, 12, 'Batch reference')
  );

  for (const p of payments) {
    lines.push(
      'TXN' +
      padLeft(p.beneficiaryBranchCode, 6, 'Payment branch code') +
      padLeft(p.beneficiaryAccountNumber, 11, 'Payment account number') +
      accountTypeCode(p.beneficiaryAccountType) +
      padLeft(formatEFTAmount(p.amount), 11, 'Payment amount') +
      padRight(p.beneficiaryName, 30, 'Payment name') +
      padRight(p.reference, 12, 'Payment reference')
    );
  }

  lines.push(
    'TRL' +
    padLeft(String(payments.length), 6, 'Batch payment count') +
    padLeft(String(totalCents), 12, 'Batch total') +
    padRight('', 50, 'Batch filler')
  );

  return lines.join('\n');
}

// ═══════════════════════════════════════════════════════════��═══════════════
// CAPITEC EFT FORMAT
// ═══════════════════��════════════════════════════════════���══════════════════

export function generateCapitecEFT(header: EFTBatchHeader, payments: EFTPayment[]): string {
  const lines: string[] = [];
  const date = formatEFTDate(header.actionDate);
  const totalCents = payments.reduce((s, p) => s + Math.round(p.amount * 100), 0);

  lines.push(
    'H,' + date + ',' +
    header.branchCode + ',' +
    header.bankAccountNumber + ',' +
    header.companyName + ',' +
    header.batchReference
  );

  for (const p of payments) {
    lines.push(
      'T,' +
      p.beneficiaryBranchCode + ',' +
      p.beneficiaryAccountNumber + ',' +
      accountTypeCode(p.beneficiaryAccountType) + ',' +
      formatEFTAmount(p.amount) + ',' +
      p.beneficiaryName + ',' +
      p.reference
    );
  }

  lines.push(
    'Z,' + payments.length + ',' + totalCents
  );

  return lines.join('\n');
}
