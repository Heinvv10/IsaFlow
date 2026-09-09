/**
 * EFT batch validation — bank account shape and fixed-width field limits.
 * Pure — no database dependencies.
 *
 * A batch that would not fit its file format is rejected here, so the caller
 * answers 400 rather than letting a builder throw mid-file.
 */

import { eftFieldWidths, eftLengthErrors, type EFTBankFormat } from './eftFieldFormat';
import type { EFTBatchHeader, EFTPayment, EFTValidationResult } from './eftService';

export function validateBankAccount(accountNumber: string, branchCode: string): { valid: boolean; error?: string } {
  if (!accountNumber || accountNumber.trim() === '') return { valid: false, error: 'Account number is required' };
  if (!branchCode || branchCode.trim() === '') return { valid: false, error: 'Branch code is required' };
  if (!/^\d+$/.test(accountNumber)) return { valid: false, error: 'Account number must contain only digits' };
  if (!/^\d{6}$/.test(branchCode)) return { valid: false, error: 'Branch code must be exactly 6 digits' };
  return { valid: true };
}

export function validateEFTBatch(header: EFTBatchHeader, payments: EFTPayment[], bank?: EFTBankFormat): EFTValidationResult {
  const errors: string[] = [];

  if (!payments || payments.length === 0) {
    errors.push('At least one payment is required');
    return { valid: false, errors, totalAmount: 0, paymentCount: 0 };
  }

  const headerAccount = validateBankAccount(header.bankAccountNumber, header.branchCode);
  if (!headerAccount.valid) errors.push(`Batch account: ${headerAccount.error}`);
  errors.push(...eftLengthErrors('Batch ', {
    branchCode: header.branchCode,
    accountNumber: header.bankAccountNumber,
    name: header.companyName,
    reference: header.batchReference,
  }, bank));

  let totalAmount = 0;
  for (let i = 0; i < payments.length; i++) {
    const p = payments[i]!;
    if (!p.beneficiaryName || p.beneficiaryName.trim() === '') errors.push(`Payment ${i + 1}: Beneficiary name is required`);
    if (!p.beneficiaryAccountNumber || p.beneficiaryAccountNumber.trim() === '') errors.push(`Payment ${i + 1}: Account number is required`);
    if (!p.amount || p.amount <= 0) errors.push(`Payment ${i + 1}: Amount must be greater than zero`);
    const account = validateBankAccount(p.beneficiaryAccountNumber, p.beneficiaryBranchCode);
    if (p.beneficiaryAccountNumber && p.beneficiaryBranchCode && !account.valid) errors.push(`Payment ${i + 1}: ${account.error}`);
    errors.push(...eftLengthErrors(`Payment ${i + 1}: `, {
      branchCode: p.beneficiaryBranchCode,
      accountNumber: p.beneficiaryAccountNumber,
      name: p.beneficiaryName,
      reference: p.reference,
      amount: p.amount,
    }, bank));
    totalAmount += p.amount || 0;
  }

  const widths = eftFieldWidths(bank);
  if (widths) {
    const totalCents = payments.reduce((sum, p) => sum + Math.round((p.amount || 0) * 100), 0);
    if (String(payments.length).length > widths.paymentCount) errors.push(`Batch payment count exceeds ${widths.paymentCount} digits`);
    if (String(totalCents).length > widths.batchTotal) errors.push(`Batch total exceeds ${widths.batchTotal} digits`);
  }

  totalAmount = Math.round(totalAmount * 100) / 100;
  return { valid: errors.length === 0, errors, totalAmount, paymentCount: payments.length };
}
