/**
 * OAuth consent-screen copy — the "this app would like to" strings.
 *
 * Deliberately a plain module rather than a const inside ConsentScopeList.tsx:
 * this is the text someone reads before granting an MCP connector access to
 * their books, and it must be assertable from the unit suite, which cannot
 * import JSX. consentScopeCopy.test.ts keeps it in step with PAT_SCOPE_META —
 * the two drifted once already, leaving the consent screen saying a token could
 * only "create and edit invoices" when it could also reduce receivables.
 */
import type { OAuthScope } from './oauth';

// Typed against the OAuth vocabulary: adding a scope to OAUTH_SCOPES without a
// label here fails tsc.
export const SCOPE_LABELS: Record<OAuthScope, string> = {
  'read:invoices': 'Read your invoices and credit notes',
  // Credit notes are named because they run the OTHER WAY to an invoice: one
  // reduces what a customer owes you, or what you owe a supplier. "Create and
  // edit invoices" did not tell anyone they were authorising that. Keep in step
  // with PAT_SCOPE_META['write:invoices'] — consentScopeCopy.test.ts asserts it.
  'write:invoices': 'Create and edit invoices, and raise or cancel credit notes against them',
  'read:bank-tx': 'Read your bank transactions',
  'write:bank-tx': 'Allocate and post bank transactions',
  // This scope is also the domain gate for the higher-impact ledger controls
  // that require write:post as a second grant. Naming only drafts and tags
  // would hide what granting the pair permits.
  'write:journals': 'Drafts/bank tags; with write:post, manage periods/year-end, depreciation, balances, reclassify, link docs, reverse',
  'write:accounts': 'Create and edit your chart of accounts',
  'read:reports': 'Read your financial reports',
  'read:contacts': 'Read your customers and suppliers',
  // Named separately from write:invoices because it is a different kind of
  // trust: this grant lets an integration change a supplier's BANKING DETAILS,
  // and nobody granting "create and edit invoices" would expect that. Keep in
  // step with PAT_SCOPE_META['write:contacts'] — consentScopeCopy.test.ts
  // asserts it.
  'write:contacts': 'Create and edit your customers and suppliers, including supplier banking details',
  'read:items': 'Read your item catalogue (products, services, prices, categories)',
  // Names the default accounts: they decide where a document line posts when it names the item. Keep in step with
  // PAT_SCOPE_META['write:items'] — consentScopeCopy.test.ts asserts it.
  'write:items': 'Create and edit your item catalogue and default accounts (using an item on a document needs its own permission)',
  'read:vat': 'Read your VAT status',
  // Deliberately separate from write:post: neither lock_vat_period nor
  // mark_vat_declared_elsewhere posts a journal — the honest description of
  // what they do is locking a filed period and clearing a pre-filing block,
  // not "posting irreversible entries". Item 10 (VAT-gaps breaker LOW): both
  // tools previously sat under write:post's label, which never mentioned
  // either action.
  'write:vat': 'Lock VAT periods and clear VAT pre-filing exceptions',
  'write:company': 'Change company tax details (VAT and income tax numbers, VAT category)',
  'write:budgets': 'Create and edit budgets (owners may also approve, lock and unlock them); needs Read reports too',
  'read:practice': 'Read your practice clients, job categories and logged time',
  'write:practice': 'Create job categories and work items, and log and submit time entries',
  // Named explicitly because payroll data is personal information under POPIA
  // and staff pay is not what anyone expects "read your reports" to cover.
  'read:payroll': 'Read your payroll — employees, pay runs, and PAYE, UIF and SDL totals',
  'write:payroll': 'Open payroll runs and post the payroll journal to your ledger',
  // #1662: hours only, on a run not yet approved. Keep in step with PAT_SCOPE_META['write:payroll-inputs'].
  'write:payroll-inputs': 'Put locked hours and overtime on a pay run not yet approved (cannot approve or post it)',
  // Copy tracks what the grant actually permits: it now also unlocks automated
  // bank allocation, which posts AP/AR journals, records customer payments as
  // confirmed, and marks supplier invoices paid. Keep in step with
  // PAT_SCOPE_META['write:post'].
  'write:post': 'Post journals, finalize documents, allocate bank transactions, and reverse posted entries in your ledger',
  'offline_access': 'Stay connected (refresh access in the background)',
};

