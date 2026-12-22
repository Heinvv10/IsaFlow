/**
 * Bank CSV Parser — Standard Bank + Nedbank + Capitec
 * Groups parsers for banks using debit/credit column formats.
 * ABSA lives in bankCsvParserAbsa.ts — it is header-mapped, not positional.
 */

import type { BankCsvParseResult } from '../types/bank.types';
import { parseCsvLines, parseAmount, normalizeDate, readBalanceCell, isNoiseRow, headerLine } from './bankCsvParserUtils';

// ── Standard Bank ─────────────────────────────────────────────────────────────
// Columns: Date, Description, Debit, Credit, Balance
// Date format: DD/MM/YYYY

export function parseStandardBankStatement(csv: string): BankCsvParseResult {
  const result: BankCsvParseResult = {
    transactions: [],
    errors: [],
    bankFormat: 'standard_bank',
  };

  const lines = parseCsvLines(csv);
  const txLines: number[] = [];

  for (let i = 1; i < lines.length; i++) {
    const fields = lines[i]!;
    if (isNoiseRow(fields)) continue; // a blank line or a Total row
    if (fields.length < 4) {
      result.errors.push({ row: i + 1, error: 'Insufficient columns' });
      continue;
    }

    const date = normalizeDate(fields[0]!, 'dd/mm/yyyy');
    if (!date) {
      result.errors.push({ row: i + 1, error: `Invalid date: ${fields[0]}` });
      continue;
    }

    const debit = parseAmount(fields[2]!);
    const credit = parseAmount(fields[3]!);

    let amount: number;
    if (credit !== null && credit > 0) {
      amount = credit;
    } else if (debit !== null && debit > 0) {
      amount = -debit;
    } else if (credit === null && debit === null) {
      result.errors.push({ row: i + 1, error: 'No debit or credit amount' });
      continue;
    } else {
      amount = 0;
    }

    txLines.push(i);
    result.transactions.push({
      transactionDate: date,
      amount,
      description: fields[1]!.trim(),
      balance: readBalanceCell(result, fields, 4, i + 1),
    });
  }

  result.csvRead = {
    lines, txLines, from: 1, header: headerLine(lines, txLines[0], 0), positional: true,
    date: (cell) => normalizeDate(cell, 'dd/mm/yyyy'), dateColumn: 0, amountColumns: [2, 3], balanceColumn: 4, minCells: 4, descriptionColumns: [1],
  };
  return result;
}

// ── Nedbank ───────────────────────────────────────────────────────────────────
// Columns: Transaction Date, Value Date, Transaction Description, Debit Amount, Credit Amount, Balance
// Date format: YYYY-MM-DD

export function parseNedbankStatement(csv: string): BankCsvParseResult {
  const result: BankCsvParseResult = {
    transactions: [],
    errors: [],
    bankFormat: 'nedbank',
  };

  const lines = parseCsvLines(csv);
  const txLines: number[] = [];

  for (let i = 1; i < lines.length; i++) {
    const fields = lines[i]!;
    if (isNoiseRow(fields)) continue; // a blank line or a Total row
    if (fields.length < 5) {
      result.errors.push({ row: i + 1, error: 'Insufficient columns' });
      continue;
    }

    const date = normalizeDate(fields[0]!, 'yyyy-mm-dd');
    if (!date) {
      result.errors.push({ row: i + 1, error: `Invalid date: ${fields[0]}` });
      continue;
    }

    const valueDate = normalizeDate(fields[1]!, 'yyyy-mm-dd');
    const debit = parseAmount(fields[3]!);
    const credit = parseAmount(fields[4]!);

    let amount: number;
    if (credit !== null && credit > 0) {
      amount = credit;
    } else if (debit !== null && debit > 0) {
      amount = -debit;
    } else {
      amount = 0;
    }

    txLines.push(i);
    result.transactions.push({
      transactionDate: date,
      valueDate: valueDate || undefined,
      amount,
      description: fields[2]!.trim(),
      balance: readBalanceCell(result, fields, 5, i + 1),
    });
  }

  result.csvRead = {
    lines, txLines, from: 1, header: headerLine(lines, txLines[0], 0), positional: true,
    date: (cell) => normalizeDate(cell, 'yyyy-mm-dd'), dateColumn: 0, amountColumns: [3, 4], balanceColumn: 5, minCells: 5, descriptionColumns: [2],
  };
  return result;
}

// ── Capitec ───────────────────────────────────────────────────────────────────
// Columns: Date, Description, Debit, Credit, Balance
// Date format: DD/MM/YYYY

export function parseCapitecStatement(csv: string): BankCsvParseResult {
  const result: BankCsvParseResult = {
    transactions: [],
    errors: [],
    bankFormat: 'capitec',
  };

  const lines = parseCsvLines(csv);
  const txLines: number[] = [];

  for (let i = 1; i < lines.length; i++) {
    const fields = lines[i]!;
    if (isNoiseRow(fields)) continue; // a blank line or a Total row
    if (fields.length < 4) {
      result.errors.push({ row: i + 1, error: 'Insufficient columns' });
      continue;
    }

    const date = normalizeDate(fields[0]!, 'dd/mm/yyyy');
    if (!date) {
      result.errors.push({ row: i + 1, error: `Invalid date: ${fields[0]}` });
      continue;
    }

    const debit = parseAmount(fields[2]!);
    const credit = parseAmount(fields[3]!);

    let amount: number;
    if (credit !== null && credit > 0) {
      amount = credit;
    } else if (debit !== null && debit > 0) {
      amount = -debit;
    } else if (credit === null && debit === null) {
      result.errors.push({ row: i + 1, error: 'No debit or credit amount' });
      continue;
    } else {
      amount = 0;
    }

    txLines.push(i);
    result.transactions.push({
      transactionDate: date,
      amount,
      description: fields[1]!.trim(),
      balance: readBalanceCell(result, fields, 4, i + 1),
    });
  }

  result.csvRead = {
    lines, txLines, from: 1, header: headerLine(lines, txLines[0], 0), positional: true,
    date: (cell) => normalizeDate(cell, 'dd/mm/yyyy'), dateColumn: 0, amountColumns: [2, 3], balanceColumn: 4, minCells: 4, descriptionColumns: [1],
  };
  return result;
}
