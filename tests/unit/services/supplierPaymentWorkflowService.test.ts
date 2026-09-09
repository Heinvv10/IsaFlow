/**
 * Real control admission is intentionally not mocked. Caller IDs and collaborator
 * fixtures cannot authorize a financial operation outside an issued transaction.
 * Actual process/void, posting and rollback proof lives in
 * tests/integration/controls/apSharedWriters.int.test.ts (payment journal/reversal,
 * missing approval and REST rollback cases). Retained controlled history is covered
 * by cashApplicationControls.int.test.ts. These units claim no financial success.
 */
import {beforeEach,expect,it,vi} from 'vitest';
const mocks=vi.hoisted(()=>({sql:vi.fn(),create:vi.fn(),post:vi.fn(),reverse:vi.fn(),payment:vi.fn()}));
vi.mock('@/lib/neon',()=>({sql:mocks.sql,withSavepoint:vi.fn(),withTransaction:vi.fn()}));
vi.mock('@/modules/accounting/services/gl/journalEntryService',()=>({createJournalEntry:mocks.create,postJournalEntry:mocks.post,reverseJournalEntry:mocks.reverse}));
vi.mock('@/modules/accounting/services/ap/supplierPaymentService',()=>({getSupplierPaymentById:mocks.payment}));
import {processSupplierPayment} from '@/modules/accounting/services/ap/supplierPaymentWorkflowService';
const company='cccccccc-0000-4000-8000-cccccccccccc',payment='aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa',user='ffffffff-0000-4000-8000-ffffffffffff';
beforeEach(()=>vi.clearAllMocks());
for(const suppliedApproval of [false,true])it(`refuses an unissued call ${suppliedApproval?'even with an approval reference':'before reading payment or financial state'}`,async()=>{
 // A permissive legacy fixture must not bypass the actual admission boundary.
 mocks.payment.mockResolvedValue({id:payment,status:'approved',totalAmount:115,allocations:[]});
 mocks.sql.mockResolvedValue([{id:payment}]);
 await expect(processSupplierPayment(company,payment,user,suppliedApproval?{approvalId:payment}:undefined)).rejects.toThrow('Authenticated control transaction required');
 expect(mocks.payment).not.toHaveBeenCalled();expect(mocks.sql).not.toHaveBeenCalled();
 expect(mocks.create).not.toHaveBeenCalled();expect(mocks.post).not.toHaveBeenCalled();expect(mocks.reverse).not.toHaveBeenCalled();
});
