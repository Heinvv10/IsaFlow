/**
 * The named refusal codes an off-cycle refusal carries (OffCycleRunRefusedError.refusal), so a route's
 * details.refusal and the MCP tools' envelope name one value each (review L2 of e9f437f366).
 */
export const PAYROLL_REFUSAL = {
  /** A termination run's leaver has no termination reason (at create and at calculate). */
  TERMINATION_REASON_MISSING: 'TERMINATION_REASON_MISSING',
  /** A bonus employee has no line on the month's final regular run (at calculate). */
  REGULAR_LINE_MISSING: 'REGULAR_LINE_MISSING',
  /** A bonus amount edit's expectedAmount is not the stored amount: someone changed it since it was read. */
  AMOUNT_CHANGED: 'AMOUNT_CHANGED',
  /** Wave 7 EL: a reopen of a run whose month's EMP201 is filed (the message names the EMP201's reference). */
  EMP201_FILED: 'EMP201_FILED',
  /** Wave 7 MP: a reopen of a run marked paid (payments were issued; corrections go through an off-cycle run). */
  RUN_PAID: 'RUN_PAID',
  /** Wave 7 CX: a cancel of a regular run that is not a calculated, never-approved run (the message names why). */
  RUN_NOT_CANCELLABLE: 'RUN_NOT_CANCELLABLE',
  /** Wave 7 GC2: a reopen of a run whose generated salary bank file pays garnishee creditors (confirm or void it first). */
  CREDITOR_FILE_UNSETTLED: 'CREDITOR_FILE_UNSETTLED',
} as const;

export type PayrollRefusalCode = typeof PAYROLL_REFUSAL[keyof typeof PAYROLL_REFUSAL];
