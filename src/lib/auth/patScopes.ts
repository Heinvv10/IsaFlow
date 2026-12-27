/**
 * PAT scope vocabulary — ZERO imports (client-bundle safe).
 * The canonical list lives here so UI pages can render it without pulling
 * the pg-backed auth modules into the browser bundle; personalAccessTokens.ts
 * re-exports it for server-side consumers.
 */
export const PAT_SCOPES = [
  'read:invoices',
  'write:invoices',
  'read:bank-tx',
  'write:bank-tx',
  'write:journals',
  'write:accounts',
  'read:reports',
  'read:contacts',
  'write:contacts',
  'read:items',
  'write:items',
  'read:vat',
  'write:vat',
  'write:company',
  'write:budgets',
  'read:practice',
  'write:practice',
  'read:payroll',
  'write:payroll',
  'write:payroll-inputs',
  'write:post',
] as const;

export type PatScope = (typeof PAT_SCOPES)[number];
