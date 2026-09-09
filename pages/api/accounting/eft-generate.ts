/**
 * EFT File Generation API
 * POST: generate EFT file for a batch payment
 */
import type { NextApiResponse } from 'next';
import { withErrorHandler } from '@/lib/api-error-handler';
import { apiResponse } from '@/lib/apiResponse';
import { withAuth, type CompanyAuthedRequest, withWriteAccess} from '@/lib/auth';
import { withCsrf } from '@/lib/auth/withCsrf';
import { sql } from '@/lib/neon';
import { log } from '@/lib/logger';
import {
  generateStandardBankACB, generateFNBEFT, generateABSAEFT,
  generateNedbankEFT, generateCapitecEFT, validateEFTBatch,
  type EFTBankFormat, type EFTBatchHeader, type EFTPayment,
} from '@/modules/accounting/services/ap/eftService';

type Row = Record<string, unknown>;
type EFTAccountType = EFTPayment['beneficiaryAccountType'];

function toEFTAccountType(value: unknown): EFTAccountType {
  return value === 'savings' || value === 'transmission' || value === 'current' ? value : 'current';
}

const GENERATORS: Record<EFTBankFormat, typeof generateStandardBankACB> = {
  standard_bank: generateStandardBankACB,
  fnb: generateFNBEFT,
  absa: generateABSAEFT,
  nedbank: generateNedbankEFT,
  capitec: generateCapitecEFT,
};

function toBankFormat(value: unknown): EFTBankFormat | null {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(GENERATORS, value)
    ? value as EFTBankFormat
    : null;
}

/** `date` columns come back from pg as Date; render the calendar day, not UTC. */
function toISODate(value: unknown): string {
  if (value instanceof Date) {
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${value.getFullYear()}-${month}-${day}`;
  }
  return String(value).slice(0, 10);
}

export async function handler(req: CompanyAuthedRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return apiResponse.methodNotAllowed(res, req.method!, ['POST']);

  const { companyId } = req;
  const { batchId, bank } = req.body;
  if (!batchId) return apiResponse.badRequest(res, 'batchId is required');
  const bankFormat = toBankFormat(bank);
  if (!bankFormat) return apiResponse.badRequest(res, `Invalid bank. Supported: ${Object.keys(GENERATORS).join(', ')}`);

  // Batch, the company paying, and the bank account it pays from — scoped to company
  const batches = await sql`
    SELECT b.batch_number, b.batch_date, c.name AS company_name,
           ga.bank_account_number, ga.bank_branch_code, ga.bank_account_type
    FROM supplier_payment_batches b
    JOIN companies c ON c.id = b.company_id
    LEFT JOIN gl_accounts ga ON ga.id = b.bank_account_id AND ga.company_id = b.company_id
    WHERE b.id = ${batchId} AND b.company_id = ${companyId}::UUID
  ` as Row[];
  const batch = batches[0];
  if (!batch) return apiResponse.notFound(res, 'Batch', batchId);

  // Get payments in batch — scoped to company via batch ownership already validated above
  const payments = await sql`
    SELECT sp.*, s.name as supplier_name, s.bank_account_number, s.bank_branch_code, s.bank_account_type, s.bank_name
    FROM supplier_payments sp
    JOIN suppliers s ON sp.supplier_id = s.id
    WHERE sp.batch_id = ${batchId} AND sp.company_id = ${companyId}::UUID
    ORDER BY sp.created_at
  ` as Row[];

  if (payments.length === 0) return apiResponse.badRequest(res, 'No payments in batch');

  // Build EFT header and payments
  const header: EFTBatchHeader = {
    companyName: String(batch.company_name || ''),
    bankAccountNumber: String(batch.bank_account_number || ''),
    branchCode: String(batch.bank_branch_code || ''),
    accountType: batch.bank_account_type === 'savings' ? 'savings' : 'current',
    batchReference: String(batch.batch_number || batchId),
    actionDate: toISODate(batch.batch_date),
  };

  const eftPayments: EFTPayment[] = payments.map((p: Row) => ({
    beneficiaryName: String(p.supplier_name || ''),
    beneficiaryAccountNumber: String(p.bank_account_number || ''),
    beneficiaryBranchCode: String(p.bank_branch_code || ''),
    beneficiaryAccountType: toEFTAccountType(p.bank_account_type),
    amount: Number(p.total_amount || 0),
    reference: String(p.reference || p.id || ''),
    beneficiaryBank: String(p.bank_name || bankFormat),
  }));

  // Validate
  const validation = validateEFTBatch(header, eftPayments, bankFormat);
  if (!validation.valid) return apiResponse.badRequest(res, 'EFT validation failed', validation.errors);

  // Generate
  const generator = GENERATORS[bankFormat];
  const fileContent = generator(header, eftPayments);
  const filename = `EFT-${bankFormat}-${header.batchReference}-${header.actionDate}.txt`;

  log.info('EFT file generated', { bank: bankFormat, batchId, payments: payments.length, total: validation.totalAmount }, 'accounting');

  return apiResponse.success(res, {
    filename,
    content: fileContent,
    bank: bankFormat,
    paymentCount: validation.paymentCount,
    totalAmount: validation.totalAmount,
  });
}

export default withAuth(withErrorHandler(withCsrf(withWriteAccess(handler))));
