/**
 * Bank CSV Parser — FNB (First National Bank)
 * Date format: YYYY/MM/DD
 * Columns: as the header names them; without such a header Date, Description, Amount, Balance, Reference
 * Amount: single column (positive = credit, negative = debit)
 */

import type { BankCsvParseResult } from '../types/bank.types';
import {
  parseCsvLines, parseAmount, normalizeDate, readBalanceCell, isNoiseRow, headerLine, headerWindow,
} from './bankCsvParserUtils';
import { mapCsvColumns, parseHeaderMappedCsv } from './bankCsvParserGeneric';

export function parseFNBStatement(csv: string): BankCsvParseResult {
  const result: BankCsvParseResult = {
    transactions: [],
    errors: [],
    bankFormat: 'fnb',
  };

  const lines = parseCsvLines(csv);
  // A header naming date, amount and description is read by name, whatever the order of the columns.
  if (headerWindow(lines).some((i) => mapCsvColumns(lines[i]!))) return parseHeaderMappedCsv(csv, { bankFormat: 'fnb' });
  const txLines: number[] = [];

  for (let i = 1; i < lines.length; i++) {
    const fields = lines[i]!;
    if (isNoiseRow(fields)) continue; // a blank line or a Total row
    if (fields.length < 3) {
      result.errors.push({ row: i + 1, error: 'Insufficient columns' });
      continue;
    }

    const date = normalizeDate(fields[0]!, 'yyyy/mm/dd');
    if (!date) {
      result.errors.push({ row: i + 1, error: `Invalid date: ${fields[0]}` });
      continue;
    }

    const amount = parseAmount(fields[2]!);
    if (amount === null) {
      result.errors.push({ row: i + 1, error: `Invalid amount: ${fields[2]}` });
      continue;
    }

    txLines.push(i);
    result.transactions.push({
      transactionDate: date,
      amount,
      description: fields[1]!.trim(),
      reference: fields.length > 4 ? fields[4]!.trim() || undefined : undefined,
      balance: readBalanceCell(result, fields, 3, i + 1),
    });
  }

  result.csvRead = {
    lines, txLines, from: 1, header: headerLine(lines, txLines[0], 0), positional: true,
    date: (cell) => normalizeDate(cell, 'yyyy/mm/dd'), dateColumn: 0, amountColumns: [2], balanceColumn: 3, minCells: 3, descriptionColumns: [1],
  };
  return result;
}
