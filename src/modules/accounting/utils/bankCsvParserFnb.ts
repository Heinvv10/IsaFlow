/**
 * Bank CSV Parser — FNB (First National Bank)
 * Date format: YYYY/MM/DD
 * Columns: Date, Description, Amount, Balance, Reference; a header naming another order is read by name
 * Amount: single column (positive = credit, negative = debit)
 */

import type { BankCsvParseResult } from '../types/bank.types';
import {
  parseCsvLines, parseAmount, normalizeDate, readBalanceCell, isNoiseRow, headerLine, headerWindow, isRunningBalanceName,
} from './bankCsvParserUtils';
import { mapCsvColumns, parseHeaderMappedCsv } from './bankCsvParserGeneric';

export function parseFNBStatement(csv: string): BankCsvParseResult {
  const result: BankCsvParseResult = {
    transactions: [],
    errors: [],
    bankFormat: 'fnb',
  };

  const lines = parseCsvLines(csv);
  const header = headerWindow(lines).map((i) => lines[i]!).find((cells) => mapCsvColumns(cells) !== null);
  const names = header ? mapCsvColumns(header) : null;
  // Date, Description, Amount is read by position: the description stored is that column alone, whatever follows.
  // Any other order is read by the names in the header.
  if (names && !(names.date === 0 && names.descriptions.includes(1) && names.amount === 2)) {
    return parseHeaderMappedCsv(csv, { bankFormat: 'fnb' });
  }
  // The balance is the column its header names as one: a reference in the usual place is not a balance.
  const balanceColumn = !header ? 3
    : [header.findIndex(isRunningBalanceName), 3].find((c) => /balance|saldo/i.test(header[c] ?? '')) ?? null;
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
      balance: balanceColumn === null ? undefined : readBalanceCell(result, fields, balanceColumn, i + 1),
    });
  }

  result.csvRead = {
    lines, txLines, from: 1, header: headerLine(lines, txLines[0], 0), positional: true,
    date: (cell) => normalizeDate(cell, 'yyyy/mm/dd'), dateColumn: 0, amountColumns: [2], balanceColumn, minCells: 3, descriptionColumns: [1],
  };
  return result;
}
