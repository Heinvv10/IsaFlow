/** Phase-0 RED: existing operation declaration has no supported authority path. */
import {expect,it,vi} from 'vitest';
const m=vi.hoisted(()=>({sql:vi.fn(),start:vi.fn(async()=> 'run'),complete:vi.fn(async()=>({succeeded:1})),fail:vi.fn()}));
vi.mock('@/lib/neon',()=>({sql:m.sql,transaction:vi.fn()}));
vi.mock('@/lib/logger',()=>({log:{info:vi.fn(),error:vi.fn(),warn:vi.fn()}}));
vi.mock('@/modules/accounting/services/core/sageMigrationService',()=>({startRun:m.start,completeRun:m.complete,failRun:m.fail}));
import {canonicalOperationRef} from '@/modules/accounting/services/controls/operationMaterializer';
import {importCustomerInvoices} from '@/modules/accounting/services/core/sageCustomerImportService';
it('accepts a persisted historical-import reference for the declared controlled operation',()=>{
 const ref={entityType:'historical_import',entityId:'11111111-1111-4111-8111-111111111111',operation:'historical_import.post' as const};
 expect(canonicalOperationRef(ref)).toEqual(ref);
});
it('refuses the actual Sage AR historical-status writer without authenticated bounded authority',async()=>{
 m.sql.mockImplementation(async(parts:TemplateStringsArray)=>{
  const text=parts.join('?');
  if(text.includes('FROM sage_customer_invoices'))return [{id:'source',sage_invoice_id:'sage',client_id:'customer',invoice_number:'SYNTHETIC-HISTORICAL',invoice_date:'2023-02-28',due_date:'2023-02-28',subtotal:'100',tax_amount:'15',total_amount:'115',outstanding_amount:'115',status:'unpaid',raw_data:{}}];
  if(text.includes('INSERT INTO customer_invoices'))return [{id:'invoice'}];
  return [];
 });
 // This is the actual legacy importer, not a mock wrapper. It currently inserts
 // an approved historical invoice and reports success with no ControlTx at all.
 await expect(importCustomerInvoices('company','person')).rejects.toThrow(/authori|control|import/i);
 expect(m.sql).not.toHaveBeenCalled();
});
