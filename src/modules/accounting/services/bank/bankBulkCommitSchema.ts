/** The request body of pages/api/accounting/bank-transactions-bulk-commit.ts, moved out for that route's line cap. */
import { z } from 'zod';
import { UUID } from '@/lib/schemas/common';

export const BulkCommitSchema = z.object({
  bankAccountId: UUID,
  bulkImportId: UUID,
  bulkSequence: z.number().int().min(1),
  filename: z.string().min(1).max(500),
  fileType: z.enum(['pdf', 'csv', 'ofx', 'qif', 'mt940']).optional(),
  statementDate: z.string().min(8).max(30),
  sourceFileSizeBytes: z.number().int().nonnegative().optional(),
  pdfBase64: z.string().optional(),
  csvContent: z.string().optional(),
  bankFormat: z.enum(['fnb', 'standard_bank', 'nedbank', 'absa', 'capitec', 'generic', 'ofx', 'qif', 'mt940', 'unknown']).optional(),
  applyBankRules: z.boolean().optional(),
}).strict();
