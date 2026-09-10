import {beforeAll,afterAll,it,expect} from 'vitest';
import {randomUUID} from 'node:crypto';
import {adminHistoricalImportFixture} from './adminHistoricalImportFixture';
let f:Awaited<ReturnType<typeof adminHistoricalImportFixture>>;
beforeAll(async()=>{f=await adminHistoricalImportFixture();},30000);
afterAll(async()=>{if(f)await f.close();});
function invoice(kind:'arInvoices'|'apInvoices'){
 return{[kind]:{records:[{invoiceNumber:randomUUID(),invoiceDate:'2023-11-14',subtotal:1000,taxAmount:150,totalAmount:1150,reference:'Synthetic retained-source migration candidate',sageId:42,...(kind==='arInvoices'?{customerName:'Synthetic admin customer'}:{supplierName:'Synthetic admin supplier'})}]}};
}
it('admits the actual active global admin without creating tenant membership',async()=>{
 expect((await f.pool.query('SELECT company_id FROM company_users WHERE user_id=$1',[f.admin])).rows).toEqual([]);
 const response=await f.request({});expect(response.status).toBe(200);expect(response.body.data.arInvoices).toEqual({created:0,skipped:0,failed:[]});
});
it('rejects an ordinary member, missing admin header and invalid CSRF before financial effects',async()=>{
 const before=await f.state();
 for(const options of [{person:f.f.u1.id},{adminHeader:false},{csrf:false}])expect((await f.request(invoice('arInvoices'),options)).status).toBe(403);
 expect(await f.state()).toEqual(before);
});
for(const kind of ['arInvoices','apInvoices'] as const){
 it(`rolls back the entire ${kind} record when the legacy route lacks historical authority`,async()=>{
  const before=await f.state(),response=await f.request(invoice(kind));expect(response.status).toBe(200);
  expect(response.body.data[kind].created).toBe(0);expect(response.body.data[kind].failed).toHaveLength(1);
  expect(response.body.data[kind].failed[0]).toMatch(kind==='arInvoices'?/explicit persisted import authorization/:/control|context|authority/i);
  expect(await f.state()).toEqual(before);
 });
 it(`supports legitimate original-period ${kind} import through the admin workflow (pending saved-authority adapter)`,async()=>{
  // This RED is a capability requirement, not authority to trust arbitrary pulled rows.
  // Replace the request with retained source + independent approval references when root freezes that interface.
  const response=await f.request(invoice(kind));expect(response.status).toBe(200);
  expect(response.body.data[kind],JSON.stringify(response.body)).toMatchObject({created:1,skipped:0,failed:[]});
  const table=kind==='arInvoices'?'customer_invoices':'supplier_invoices';
  const rows=(await f.pool.query(`SELECT invoice_date::text,total_amount::text FROM ${table} WHERE company_id=$1`,[f.f.companyA])).rows;
  expect(rows).toContainEqual({invoice_date:'2023-11-14',total_amount:'1150.00'});
 });
}
