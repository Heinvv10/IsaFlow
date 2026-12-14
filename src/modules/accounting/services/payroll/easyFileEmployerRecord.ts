/**
 * The e@syFile employer record (codes 2010-2082, BRS V25.3.0): validation and field lines.
 * Moved out of easyFileExportService.ts unchanged (module split ahead of wave 7 CW); the service re-exports it.
 */

import { UsageError, formatField, isValidPayeRef, isValidSdlRef, isValidUifRef } from './easyFileFields';
import type { EmployerInput } from './easyFileTypes';

function validateEmployer(e: EmployerInput): void {
  if (!e.tradingName.trim()) throw new UsageError('Employer trading name (code 2010) is required');
  if (!isValidPayeRef(e.payeReferenceNumber)) {
    throw new UsageError('Employer PAYE reference number (code 2020) is invalid — expected 10 digits starting with 7 (or 0/1/2/3/9 if not registered for PAYE)');
  }
  if (e.sdlReferenceNumber && !isValidSdlRef(e.sdlReferenceNumber)) {
    throw new UsageError('Employer SDL reference number (code 2022) must be "L" + 9 digits');
  }
  if (e.uifReferenceNumber && !isValidUifRef(e.uifReferenceNumber)) {
    throw new UsageError('Employer UIF reference number (code 2024) must be "U" + 9 digits');
  }
  if (!e.contactFirstName.trim()) throw new UsageError('Employer contact first name (code 2025) is required');
  if (!e.contactSurname.trim()) throw new UsageError('Employer contact surname (code 2036) is required');
  if (!e.contactBusinessPhone && !e.contactCellPhone) {
    throw new UsageError('Employer contact requires either a business phone (2026) or a cell phone (2040)');
  }
  if (e.transactionYear < 1999) throw new UsageError('Transaction year (code 2030) must be 1999 or later');
  if (!/^[12][0-9]{3}(02|08)$/.test(String(e.reconciliationPeriod))) {
    throw new UsageError('Reconciliation period (code 2031) must be CCYYMM with MM = 02 (annual) or 08 (interim)');
  }
  if (!e.physicalStreet.trim()) throw new UsageError('Employer physical street/farm (code 2064) is required');
  if (!e.physicalSuburb && !e.physicalCity) {
    throw new UsageError('Employer physical address requires either a suburb (2065) or a city (2066)');
  }
  if (!/^\d{4}$/.test(e.physicalPostalCode) || e.physicalPostalCode === '0000') {
    throw new UsageError('Employer physical postal code (code 2080) must be 4 digits and not 0000');
  }
  if (e.sic7Code && !/^\d{5}$/.test(e.sic7Code)) {
    throw new UsageError('Employer SIC7 code (code 2082) must be 5 digits');
  }
}

export function buildEmployerRecord(e: EmployerInput): string[] {
  validateEmployer(e);
  const lines: (string | null)[] = [
    formatField(2010, e.tradingName, 'FT'),
    formatField(2015, 'LIVE', 'A'),
    // N10 (BRS V25.3.0 p. 10): unquoted, every digit kept.
    formatField(2020, e.payeReferenceNumber, 'ND'),
    formatField(2022, e.sdlReferenceNumber, 'AN'),
    formatField(2024, e.uifReferenceNumber, 'AN'),
    formatField(2025, e.contactFirstName, 'A'),
    formatField(2036, e.contactSurname, 'A'),
    formatField(2026, e.contactBusinessPhone, 'AN'),
    formatField(2040, e.contactCellPhone, 'AN'),
    formatField(2027, e.contactEmail, 'FT'),
    formatField(2028, 'IsaFlow', 'FT'),
    formatField(2029, 'IsaFlow Payroll', 'FT'),
    formatField(2030, e.transactionYear, 'N'),
    formatField(2031, e.reconciliationPeriod, 'N'),
    formatField(2082, e.sic7Code, 'AN'),
    formatField(2037, 'N', 'A'),
    formatField(2064, e.physicalStreet, 'FT'),
    formatField(2065, e.physicalSuburb, 'FT'),
    formatField(2066, e.physicalCity, 'FT'),
    formatField(2080, e.physicalPostalCode, 'AN'),
    formatField(2081, 'ZA', 'A'),
    formatField(9999, 'N4', 'N'),
  ];
  // Replace the placeholder 9999 with the fixed "9999,9999" terminator so the
  // record count stays truthful.
  lines[lines.length - 1] = '9999,9999';
  return lines.filter((l): l is string => l !== null);
}
