/**
 * UI metadata for the PAT scope vocabulary. Typed Record<PatScope, …> makes
 * this compile-time exhaustive: adding a scope to PAT_SCOPES without adding
 * its label/description here fails tsc, and the drift-guard test
 * (tests/unit/auth/patScopeMeta.test.ts) closes the reverse direction.
 * Consumed by pages/developer/personal-tokens.tsx.
 */
import type { PatScope } from './patScopes';

export interface PatScopeMeta {
  label: string;
  desc: string;
}

export const PAT_SCOPE_META: Record<PatScope, PatScopeMeta> = {
  'read:practice': {
    label: 'Read practice management',
    desc: 'Practice clients, the job category / work item taxonomy, and logged time entries.',
  },
  'write:practice': {
    label: 'Write practice management',
    desc: 'Create job categories and work items, and log and submit time entries. Time entries carry a rate and feed WIP and client invoicing, but post nothing to the ledger.',
  },
  'read:payroll': {
    label: 'Read payroll',
    desc: 'Employees, pay runs, and the PAYE/UIF/SDL totals on them. SA identity and tax numbers are masked to the last four digits unless explicitly requested.',
  },
  'write:payroll': {
    label: 'Write payroll',
    desc: 'Open a payroll run for a month, and post an approved run\'s journal to the general ledger. Posting also needs write:post.',
  },
  'write:payroll-inputs': {
    label: 'Write payroll hours',
    // Narrow on purpose (#1662): a time-and-attendance system feeding hours needs nothing else of payroll.
    desc: 'Put locked hours from a time-and-attendance system (FibreFlow) on a pay run that is not yet approved: hours, overtime, Sunday and public-holiday overtime, priced at each employee\'s own rate. Cannot open, calculate, approve or post a run, or change an employee.',
  },
  'read:reports': {
    label: 'Read reports',
    desc: 'Trial balance, income statement, balance sheet, etc.',
  },
  'read:invoices': {
    label: 'Read invoices',
    desc: 'List and view customer/supplier invoices',
  },
  'write:invoices': {
    label: 'Write invoices and credit notes',
    // Credit notes are named explicitly because this is consent text. They run
    // the other way to an invoice — a credit note REDUCES a receivable or a
    // payable, and approving one that is linked to an invoice also reduces that
    // invoice's outstanding balance. Someone granting "post invoices" would not
    // otherwise know they had authorised that.
    desc: 'Create, edit and post invoices, and raise or cancel credit notes against them (a credit note reduces what is owed)',
  },
  'read:bank-tx': {
    label: 'Read bank transactions',
    desc: 'View imported bank statements and allocations',
  },
  'write:bank-tx': {
    label: 'Write bank transactions',
    desc: 'Allocate, edit, and post bank transactions',
  },
  'write:accounts': {
    label: 'Write chart of accounts',
    desc: 'Create, edit and deactivate GL accounts, including changing an account\'s subtype and parent. Does not post anything to the ledger.',
  },
  'write:journals': {
    label: 'Write journals',
    desc: 'Create draft journals and update bank transaction tags. Combined with write:post, this also allows changing journal tags; closing/reopening fiscal periods; year-end close; depreciation runs; opening balances; reclassifications; journal-document links; and journal reversals.',
  },
  'read:contacts': {
    label: 'Read contacts',
    desc: 'List customers and suppliers, including balances',
  },
  'write:contacts': {
    label: 'Write contacts',
    // Banking details are called out explicitly because this is consent text
    // and they are the field whose misuse costs real money: a supplier's bank
    // account number is what a payment run pays into.
    desc: 'Create and edit customers and suppliers, including a supplier\'s bank name, account number and branch code. Posts nothing to the ledger and cannot delete a contact.',
  },
  'read:items': {
    label: 'Read items',
    desc: 'The item catalogue: products and services with their codes, prices, categories and default accounts',
  },
  'write:items': {
    label: 'Write items',
    // Default accounts are named because they decide where a document line posts when it names the item.
    desc: 'Create, edit and deactivate catalogue items and their categories, including the sales and purchases accounts a document line defaults to. Putting an item on a purchase order, bill, invoice or quote line is governed by that document\'s own permission, not this one. Posts nothing to the ledger and cannot delete an item.',
  },
  'read:vat': {
    label: 'Read VAT status',
    desc: 'Current VAT201 period summary and VAT return status',
  },
  'write:vat': {
    label: 'Write VAT controls',
    // Deliberately separate from write:post — neither action posts a journal.
    desc: 'Lock a VAT period as filed (stops later postings from moving its figures) and clear a VAT pre-filing exception with a reason, so eFiling or a manual mark-submitted may proceed. Posts nothing to the ledger.',
  },
  'write:company': {
    label: 'Change company tax details',
    // Separate from write:vat: that one locks filed periods; this edits the company's own registration data.
    desc: 'Change the company VAT number, income tax number and VAT category (moving the category moves VAT period boundaries; a company with VAT returns on file must acknowledge it). Owner or admin only. Posts nothing to the ledger.',
  },
  'write:budgets': {
    label: 'Write budgets',
    // Separate from write:accounts: budget amounts are plans, not chart master data. Approve, lock, unlock and
    // set primary stay a person's act unless the token's user is the owner.
    desc: 'Create, seed and delete budget versions, set and restore budget amounts and notes. Every budget write also needs Read reports (its dry run shows budget figures). Only an owner\'s token may approve, lock, unlock or make a version primary. Posts nothing to the ledger.',
  },
  'write:post': {
    label: 'Post, finalize & allocate (irreversible)',
    desc: 'Allows this token to POST journals, finalize documents, allocate bank transactions, and REVERSE posted entries on its own — an allocation posts an AP/AR journal, records a customer payment as confirmed, and marks a supplier invoice paid; cancelling a credit note reverses its journal. Grant only if you trust this integration.',
  },
};
