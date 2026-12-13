/**
 * Assembles MCP_TOOLS into the singleton registry the transport dispatches
 * through. Read tools register here (Task 2.6); write/post tools append in
 * Phase 3. The drift-guard test keeps CLIENT_MCP_TOOL_NAMES in sync.
 */
import { McpRegistry } from './registry';
import { companyProfileTool, listCompaniesTool } from './tools/company';
import type { McpTool } from './types';
import { makeTokenInfoTool } from './tools/tokenInfo';
import { findByExternalRefTool } from './tools/externalRef';
import { listGlAccountsTool, searchGlTool } from './tools/reports';
import { trialBalanceTool } from './tools/reportsTrialBalance';
import { getInvoiceTool, listInvoicesTool, listQuotesTool } from './tools/invoices';
import { listCustomersTool, listSuppliersTool } from './tools/contacts';
import { bankAccountsStatusTool, listBankTransactionsTool } from './tools/bank';
import { listImportBatchesTool } from './tools/importBatches';
import { reconcileSubledgerTool } from './tools/reconcileSubledger';
import { partyLedgerCheckTool } from './tools/partyLedgerCheck';
import { generalLedgerTool } from './tools/generalLedger';
import { balanceSheetTool } from './tools/reportsBalanceSheet';
import { agedCreditorsTool, agedDebtorsTool } from './tools/reportsAging';
import { dueByDateTool } from './tools/reportsDueByDate';
import { profitAndLossTool } from './tools/reportsProfitAndLoss';
import { listJournalsTool } from './tools/journals';
import { attachDocumentTool } from './tools/writeAttachDocument';
import { attachEntityDocumentTool } from './tools/writeAttachEntityDocument';
import { createUploadUrlsTool } from './tools/writeCreateUploadUrls';
import { finalizeUploadsTool } from './tools/writeFinalizeUploads';
import { getMatchCandidatesTool } from './tools/bankMatch';
import { listUnappliedReceiptsTool, suggestReceiptMatchesTool } from './tools/receipts';
import { listUnappliedPaymentsTool } from './tools/supplierPayments';
import { listSupplierPaymentsTool } from './tools/listSupplierPayments';
import { listPurchaseOrdersTool } from './tools/listPurchaseOrders';
import { getPurchaseOrderTool } from './tools/getPurchaseOrder';
import { listGoodsReceivedTool, getGoodsReceivedTool } from './tools/goodsReceivedReadTools';
import { poStatusReportTool } from './tools/poStatusReportTool';
import { committedSpendTool } from './tools/committedSpendTool';
import { findDoubleSettlementsTool } from './tools/findDoubleSettlements';
import { applyReceiptToInvoiceTool } from './tools/writeApplyReceipt';
import { applyPaymentToSupplierInvoiceTool } from './tools/writeApplySupplierPayment';
import { reverseJournalEntryTool } from './tools/writeJournalReverse';
import { settleByContraTool } from './tools/writeSettleByContra';
import {
  createCustomerTool,
  updateCustomerTool,
  createSupplierTool,
  updateSupplierTool,
} from './tools/writeContacts';
import { vatStatusTool } from './tools/vat';
import { chartOfAccountsHealthTool, dataIntegrityChecksTool } from './tools/integrity';
import { lockVatPeriodTool, vat201ExportTool, vatReconciliationTool } from './tools/vatReports';
import { markVatDeclaredElsewhereTool } from './tools/vatDeclaredElsewhere';
import { vatExceptionsTool } from './tools/vatExceptions';
import { documentVatHistoryTool } from './tools/documentVatHistory';
import { linkDocumentToJournalTool } from './tools/journalDocumentLink';
import { listAgentPostingsTool } from './tools/agentActivity';
import { auditTrailTool } from './tools/auditTrail';
import { entityHistoryTool } from './tools/entityHistory';
import { auditSnapshotsTool, compareAuditSnapshotTool, takeAuditSnapshotTool } from './tools/auditSnapshots';
import {
  listDocumentsTool,
  getDocumentTool,
  listUnsupportedTransactionsTool,
} from './tools/documents';
import { listMissingDocumentsTool } from './tools/missingDocuments';
import { listProofsOfPaymentTool } from './tools/listProofsOfPayment';
import {
  createDraftInvoiceTool,
  createDraftQuoteTool,
  finalizeInvoiceTool,
} from './tools/writeInvoices';
import { createDraftJournalTool, postJournalTool } from './tools/writeJournals';
import { RECURRING_JOURNAL_TOOLS } from './tools/recurringJournalToolSet';
import { BUDGET_READ_TOOLS, BUDGET_WRITE_TOOLS } from './tools/budgetToolSet';
import { proposeReclassificationTool } from './tools/reclassificationPropose';
import { postReclassificationBatchTool } from './tools/writeReclassification';
import { suggestBankAllocationTool } from './tools/writeBank';
import { allocateBankTransactionTool, reverseBankAllocationTool } from './tools/writeBankAllocate';
import { reallocateBankTransactionTool } from './tools/writeBankReallocate';
import { bulkChangeBankVatTool } from './tools/writeBankChangeVat';
import { updateCompanyProfileTool } from './tools/writeCompanyProfile';
import { importBankStatementTool, undoBankImportTool } from './tools/writeBankImport';
import {
  bulkAllocateBankTransactionsTool,
} from './tools/writeBankBulkAllocate';
import { autoApplyUnappliedTool } from './tools/writeAutoApplyUnapplied';
import { applyCreditNoteTool } from './tools/writeApplyCreditNote';
import { adjustCreditNoteApplicationTool } from './tools/writeAdjustCreditNoteApplication';
import { cancelSupplierInvoiceTool } from './tools/writeCancelSupplierInvoice';
import { cancelCustomerInvoiceTool } from './tools/writeCancelCustomerInvoice';
import { deleteDraftCreditNoteTool } from './tools/writeDeleteDraftCreditNote';
import { updateSupplierInvoiceTool } from './tools/writeUpdateSupplierInvoice';
import { reapplyPaymentTermsTool } from './tools/writeReapplyPaymentTerms';
import { reapplyCustomerPaymentTermsTool } from './tools/writeReapplyCustomerPaymentTerms';
import { unapplyCreditNoteTool, unapplySupplierPaymentTool } from './tools/writeUnapply';
import { reverseBankAllocationBatchTool } from './tools/writeBankReverseBatch';
import { reverseAllocationsTool } from './tools/writeBankReverseRange';
import { setOpeningBalanceTool } from './tools/writeOpeningBalance';
import {
  createGlAccountTool,
  updateGlAccountTool,
  deactivateGlAccountTool,
} from './tools/writeGlAccounts';
import { mergeGlAccountsTool } from './tools/writeMergeGlAccounts';
import { listSupplierInvoicesTool, getSupplierInvoiceTool } from './tools/supplierInvoices';
import {
  createSupplierInvoiceTool,
  approveSupplierInvoiceTool,
} from './tools/writeSupplierInvoices';
import { bulkCreateSupplierInvoicesTool } from './tools/writeBulkInvoices';
import { bulkCreatePurchaseOrdersTool } from './tools/writeBulkPurchaseOrders';
import { linkBillsToPurchaseOrderTool } from './tools/writeLinkBillsToPurchaseOrder';
import { unlinkBillFromPurchaseOrderTool } from './tools/writeUnlinkBillFromPurchaseOrder';
import { updatePurchaseOrderTool } from './tools/writeUpdatePurchaseOrder';
import { cancelPurchaseOrderTool } from './tools/writeCancelPurchaseOrder';
import { closePurchaseOrderTool } from './tools/writeClosePurchaseOrder';
import { setPurchaseOrderStatusTool } from './tools/writeSetPurchaseOrderStatus';
import { createGoodsReceivedTool } from './tools/writeCreateGoodsReceived';
import { cancelGoodsReceivedTool } from './tools/writeCancelGoodsReceived';
import { bulkApproveSupplierInvoicesTool } from './tools/writeBulkApproveSupplierInvoices';
import { bulkFinalizeInvoicesTool } from './tools/writeBulkFinalizeInvoices';
import { bulkApproveCreditNotesTool } from './tools/writeBulkApproveCreditNotes';
import { bulkCreateCustomerInvoicesTool } from './tools/writeBulkCustomerInvoices';
import { voidReceiptTool, voidPaymentTool } from './tools/writeVoidPayments';
import { listBankRulesTool, getBankRuleTool } from './tools/bankRules';
import { listCreditNotesTool, getCreditNoteTool } from './tools/creditNotes';
import {
  createCreditNoteTool,
  approveCreditNoteTool,
  cancelCreditNoteTool,
} from './tools/writeCreditNotes';
import {
  listBankReconciliationsTool,
  cancelBankReconciliationTool,
  reopenBankReconciliationTool,
} from './tools/bankReconciliations';
import {
  createBankRuleTool,
  updateBankRuleTool,
  disableBankRuleTool,
} from './tools/writeBankRules';
import {
  listPracticeClientsTool,
  listJobCategoriesTool,
  listWorkItemsTool,
  listTimeEntriesTool,
} from './tools/practice';
import { createJobCategoryTool, createWorkItemTool } from './tools/writePracticeSetup';
import { listEmployeesTool, listPayRunsTool } from './tools/payroll';
import {
  getEmployeeTool,
  listEmployeeComponentsTool,
  listPayrollComponentsTool,
} from './tools/payrollComponents';
import { emp201StatusTool, irp5DataTool } from './tools/payrollSars';
import {
  customerStatementTool,
  projectProfitabilityTool,
  wipReportTool,
} from './tools/domainReports';
import { budgetVarianceTool } from './tools/budgetVariance';
import { jobCostReportTool } from './tools/jobCost';
import { listFixedAssetsTool, assetRegisterTool } from './tools/assets';
import { reconcileFixedAssetsTool } from './tools/reconcileFixedAssets';
import { runDepreciationTool } from './tools/writeDepreciation';
import { createFixedAssetTool } from './tools/writeCreateFixedAsset';
import { deleteFixedAssetTool } from './tools/writeDeleteFixedAsset';
import { stockValuationTool, supplierStatementTool } from './tools/inventoryAndAp';
import { ITEM_READ_TOOLS, ITEM_WRITE_TOOLS } from './tools/itemToolSet';
import { createPayRunTool, postPayrollJournalTool } from './tools/writePayroll';
import {
  assignEmployeeComponentTool,
  createEmployeeTool,
  endEmployeeComponentTool,
  updateEmployeeTool,
} from './tools/writeEmployees';
import { approvePayRunTool, calculatePayRunTool } from './tools/writePayrollRun';
import { bookEtiForMonthTool } from './tools/bookEtiForMonth';
import {
  listFiscalPeriodsTool,
  getFiscalPeriodTool,
  periodCloseChecklistTool,
} from './tools/fiscalPeriods';
import { bankStatementCoverageTool, getOpeningBalancesTool } from './tools/bankCoverage';
import {
  closeFiscalPeriodTool,
  reopenFiscalPeriodTool,
  yearEndCloseTool,
} from './tools/writeFiscalPeriods';
import { performBankReconciliationTool } from './tools/writeBankReconciliation';
import { logTimeEntryTool, submitTimeEntriesTool } from './tools/writePracticeTime';
import { DIMENSION_READ_TOOLS, DIMENSION_WRITE_TOOLS } from './tools/dimensionToolSet';

// token_info lists the tools each granted scope opens, from this very list: a function (hoisted, annotated) breaks the cycle a
// closure over MCP_TOOLS would make in its own initializer.
function registeredTools(): readonly McpTool[] { return MCP_TOOLS; }
const tokenInfoTool = makeTokenInfoTool(registeredTools);

export const MCP_TOOLS = [
  // read (64)
  companyProfileTool,
  listCompaniesTool,
  tokenInfoTool,
  findByExternalRefTool,
  trialBalanceTool,
  profitAndLossTool,
  balanceSheetTool,
  agedDebtorsTool,
  agedCreditorsTool,
  dueByDateTool,
  reconcileSubledgerTool,
  partyLedgerCheckTool,
  generalLedgerTool,
  searchGlTool,
  listGlAccountsTool,
  listInvoicesTool,
  getInvoiceTool,
  listQuotesTool,
  listCustomersTool,
  listSuppliersTool,
  bankAccountsStatusTool,
  listBankTransactionsTool,
  getMatchCandidatesTool,
  vatStatusTool,
  vatReconciliationTool,
  vat201ExportTool,
  vatExceptionsTool,
  // Brief step 5a: every VAT line tied to one document, and what it carries now.
  documentVatHistoryTool,
  dataIntegrityChecksTool,
  chartOfAccountsHealthTool,
  listAgentPostingsTool,
  // Governance (W5). audit_trail supersedes list_agent_postings, which stays
  // registered: it is on the wire and agents are mid-flight against it.
  auditTrailTool,
  // Forensic-controls step 3: master-data change history (migration 888).
  entityHistoryTool,
  // Forensic-controls step 4: sealed audit snapshots and comparisons (migration 891).
  auditSnapshotsTool,
  compareAuditSnapshotTool,
  listDocumentsTool,
  getDocumentTool,
  listUnsupportedTransactionsTool,
  listMissingDocumentsTool,
  // POP inbox: each ABSA proof of payment and whether it attached to a bank line / archived to SharePoint.
  listProofsOfPaymentTool,
  listSupplierInvoicesTool,
  getSupplierInvoiceTool,
  listBankRulesTool,
  getBankRuleTool,
  listImportBatchesTool,
  listJournalsTool,
  listBankReconciliationsTool,
  listPracticeClientsTool,
  listJobCategoriesTool,
  listWorkItemsTool,
  listTimeEntriesTool,
  listCreditNotesTool,
  getCreditNoteTool,
  suggestReceiptMatchesTool,
  listUnappliedReceiptsTool,
  listUnappliedPaymentsTool,
  listSupplierPaymentsTool,
  listPurchaseOrdersTool,
  getPurchaseOrderTool,
  listGoodsReceivedTool,
  getGoodsReceivedTool,
  poStatusReportTool,
  // Section 5 (docs/design/mcp-po-reports.md): the two PO reports; committed_spend is budget_remaining's committed read by group.
  committedSpendTool,
  findDoubleSettlementsTool,
  // Period control and bank completeness (W3). The five reads that let a caller
  // see the posting lock and prove a bank account's history.
  listFiscalPeriodsTool,
  getFiscalPeriodTool,
  periodCloseChecklistTool,
  bankStatementCoverageTool,
  getOpeningBalancesTool,
  // New domains (W6): payroll, statements, project P&L, WIP, assets, inventory
  // and job costing. All reads.
  listEmployeesTool,
  getEmployeeTool,
  listPayrollComponentsTool,
  listEmployeeComponentsTool,
  listPayRunsTool,
  emp201StatusTool,
  irp5DataTool,
  customerStatementTool,
  projectProfitabilityTool,
  wipReportTool,
  listFixedAssetsTool,
  assetRegisterTool,
  reconcileFixedAssetsTool,
  runDepreciationTool,
  // Item master (Phase A): list_items, get_item, list_item_categories.
  ...ITEM_READ_TOOLS,
  stockValuationTool,
  supplierStatementTool,
  jobCostReportTool,
  budgetVarianceTool,
  // Budget versions and amounts (list_budget_versions, get_budget).
  ...BUDGET_READ_TOOLS,
  proposeReclassificationTool,
  // CC1 / CC2 / BU masters (dimensions Phase 1).
  ...DIMENSION_READ_TOOLS,
  // write (56) — drafts + suggest + import/undo are write; post/finalize/allocate/reverse
  // (single and batch) additionally require write:post. Import posts nothing, so
  // it stays off write:post.
  createDraftInvoiceTool,
  createDraftQuoteTool,
  createDraftJournalTool,
  suggestBankAllocationTool,
  postJournalTool,
  finalizeInvoiceTool,
  bulkFinalizeInvoicesTool,
  allocateBankTransactionTool,
  reverseBankAllocationTool,
  reallocateBankTransactionTool,
  bulkChangeBankVatTool,
  updateCompanyProfileTool,
  bulkAllocateBankTransactionsTool,
  autoApplyUnappliedTool,
  applyCreditNoteTool,
  cancelSupplierInvoiceTool,
  cancelCustomerInvoiceTool,
  deleteDraftCreditNoteTool,
  ...RECURRING_JOURNAL_TOOLS,
  // Budget writes: versions, seed, amounts, notes, restore; approve/lock/unlock/primary on an owner's token only.
  ...BUDGET_WRITE_TOOLS,
  createFixedAssetTool,
  deleteFixedAssetTool,
  updateSupplierInvoiceTool,
  reapplyPaymentTermsTool,
  reapplyCustomerPaymentTermsTool,
  unapplySupplierPaymentTool,
  unapplyCreditNoteTool,
  adjustCreditNoteApplicationTool,
  reverseBankAllocationBatchTool,
  postReclassificationBatchTool,
  importBankStatementTool,
  undoBankImportTool,
  createGlAccountTool,
  updateGlAccountTool,
  deactivateGlAccountTool,
  mergeGlAccountsTool,
  createSupplierInvoiceTool,
  approveSupplierInvoiceTool,
  bulkCreateSupplierInvoicesTool,
  // Purchase orders with the caller's own numbers (Sage PO migration). Posts nothing.
  bulkCreatePurchaseOrdersTool,
  // Which bills were billed against which POs (Sage FromDocument links). Posts nothing.
  linkBillsToPurchaseOrderTool,
  unlinkBillFromPurchaseOrderTool,
  // PO maintenance: edit, cancel, short-close, set an imported PO's status. Posts nothing.
  updatePurchaseOrderTool,
  cancelPurchaseOrderTool,
  closePurchaseOrderTool,
  setPurchaseOrderStatusTool,
  // Goods received notes: receive against a PO, cancel a receipt. Posts nothing.
  createGoodsReceivedTool,
  cancelGoodsReceivedTool,
  bulkApproveSupplierInvoicesTool,
  bulkCreateCustomerInvoicesTool,
  voidReceiptTool,
  voidPaymentTool,
  createBankRuleTool,
  updateBankRuleTool,
  disableBankRuleTool,
  reverseAllocationsTool,
  setOpeningBalanceTool,
  attachDocumentTool,
  attachEntityDocumentTool,
  // Two-step attach with no bytes in the call: URLs first, then verify + write. Post nothing.
  createUploadUrlsTool,
  finalizeUploadsTool,
  cancelBankReconciliationTool,
  // Reopening posts nothing but undoes a sign-off, so requiresPost (as reopen_fiscal_period).
  reopenBankReconciliationTool,
  // Practice: setup posts nothing; log/submit book billable hours that feed WIP
  // and invoicing but write no journal, so neither is requiresPost.
  createJobCategoryTool,
  createWorkItemTool,
  logTimeEntryTool,
  submitTimeEntriesTool,
  createCreditNoteTool,
  approveCreditNoteTool,
  bulkApproveCreditNotesTool,
  cancelCreditNoteTool,
  // Payroll: create_pay_run opens an empty period and posts nothing, so it is
  // not requiresPost. post_payroll_journal writes to gl_journal_entries and is.
  createPayRunTool,
  calculatePayRunTool,
  approvePayRunTool,
  bookEtiForMonthTool,
  postPayrollJournalTool,
  createEmployeeTool,
  updateEmployeeTool,
  assignEmployeeComponentTool,
  endEmployeeComponentTool,
  // Cash application: moves a customer's outstanding balance, and on the
  // bank-line branch posts DR Bank / CR Accounts Receivable. requiresPost.
  applyReceiptToInvoiceTool,
  applyPaymentToSupplierInvoiceTool,
  reverseJournalEntryTool,
  settleByContraTool,
  // Contacts: post nothing, and sit on their own write:contacts scope because
  // a supplier's bank account number is editable here.
  createCustomerTool,
  updateCustomerTool,
  createSupplierTool,
  updateSupplierTool,
  // Period control: close/reopen a period and close a year. All three require
  // write:post — each one changes what may post, or posts to equity.
  closeFiscalPeriodTool,
  reopenFiscalPeriodTool,
  yearEndCloseTool,
  performBankReconciliationTool,
  // Records that a VAT period has been filed. requiresScope 'write:vat' (NOT
  // requiresPost — it never posts a journal) because it freezes a filed
  // return: a control an agent can set without that scope is not one.
  lockVatPeriodTool,
  // Forensic-controls step 4: an append-only sealed snapshot. Owner / admin; requiresScope write:journals.
  takeAuditSnapshotTool,
  // Marks/unmarks a document "VAT declared outside IsaFlow" — never posts to
  // the GL. requiresScope 'write:vat' (NOT requiresPost) because it changes
  // what blocks a VAT period lock.
  markVatDeclaredElsewhereTool,
  // Links/unlinks a captured document to a posted journal — never posts to
  // the GL. requiresPost because it changes what blocks a VAT exception/lock.
  linkDocumentToJournalTool,
  // CC1 / CC2 / BU: masters and defaults post nothing; split, tag and its reversal require write:post.
  ...DIMENSION_WRITE_TOOLS,
  // Item master (Phase A): bulk_upsert_items, update_item, deactivate_item, upsert_item_category. write:items; post nothing.
  ...ITEM_WRITE_TOOLS,
] as const;

export const mcpRegistry = new McpRegistry();
for (const tool of MCP_TOOLS) {
  mcpRegistry.register(tool);
}
