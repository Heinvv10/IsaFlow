/** Phase-0 real writer RED; all records belong to a disposable synthetic fixture. */
import {afterAll,beforeAll,expect,it,vi} from 'vitest';
import {randomUUID,randomBytes} from 'node:crypto';
import {Pool} from 'pg';
import {fixtureConfigFromEnv} from '../../../scripts/forensic/fixture-bootstrap';
import {provisionForensicFixture,validateFixtureTarget,type ForensicFixture} from '../forensic-fixture';
import {withControlRequest} from '@/modules/accounting/services/controls/context';
import {importARInvoices} from '@/modules/accounting/services/core/migrationImportService';
import {commitARInvoice} from '@/modules/admin/services/sageMigrationCommitService';
process.env.ENCRYPTION_KEY=randomBytes(32).toString('hex');
process.env.CONTROL_FINGERPRINT_KEY=randomBytes(32).toString('hex');
const config=fixtureConfigFromEnv(process.env),target=validateFixtureTarget(config);
const pool=new Pool({connectionString:target.connectionString,ssl:false,max:2,statement_timeout:5000});
let fixture:ForensicFixture;
const session=randomUUID(),customer=randomUUID();
beforeAll(async()=>{
 fixture=await provisionForensicFixture(config);
 await pool.query("UPDATE companies SET default_currency='ZAR',lockdown_enabled=false WHERE id=$1",[fixture.companyA]);
 await pool.query("INSERT INTO customers(id,company_id,name) VALUES($1,$2,'Synthetic Historical Customer')",[customer,fixture.companyA]);
 await pool.query("INSERT INTO migration_sessions(id,company_id,source_system,started_by) VALUES($1,$2,'sage_cloud',$3)",[session,fixture.companyA,fixture.u1.id]);
 for(const [subtype,type] of [['receivable','asset'],['default_revenue','revenue'],['vat_output','liability']])await pool.query(`INSERT INTO gl_accounts(company_id,account_code,account_name,account_type,account_subtype,normal_balance,is_active,is_system_account,level)
  VALUES($1,$2,$2,$3,$4,'debit',true,true,3)`,[fixture.companyA,`HIST-${subtype}`,type,subtype]);
 await pool.query(`INSERT INTO fiscal_periods(company_id,period_name,period_number,fiscal_year,start_date,end_date,status)
  VALUES($1,'Synthetic historical closed period',2,2023,'2023-02-01','2023-02-28','closed')`,[fixture.companyA]);
 await pool.query("UPDATE company_users SET role='viewer' WHERE company_id=$1 AND user_id=$2",[fixture.companyA,fixture.u1.id]);
});
afterAll(async()=>{await pool.end();});
it('leaves no active AR invoice when an unauthorized historical import cannot post',async()=>{
 const client=await pool.connect();
 let firstQueryError:unknown;
 const realQuery=client.query.bind(client);
 vi.spyOn(client,'query').mockImplementation((async(...args:Parameters<typeof client.query>)=>{
  try{return await realQuery(...args);}catch(error){firstQueryError??=error;throw error;}
 }) as typeof client.query);
 try{
  await client.query('BEGIN');await client.query('SET LOCAL ROLE app_user');
  const claims={sub:fixture.u1.id,company_id:fixture.companyA,role:'authenticated'};
  await client.query("SELECT set_config('request.jwt.claims',$1,true),set_config('app.current_company_id',$2,true)",[JSON.stringify(claims),fixture.companyA]);
  await withControlRequest({client,userId:fixture.u1.id,companyId:fixture.companyA,claims},
   {personId:fixture.u1.id,companyId:fixture.companyA,authMethod:'cookie'},()=>importARInvoices(fixture.companyA,session,[{
    invoiceNumber:'SYNTHETIC-HISTORICAL-UNAUTHORIZED',customerName:'Synthetic Historical Customer',invoiceDate:'2023-02-28',dueDate:'2023-02-28',subtotal:100,taxAmount:15,totalAmount:115,amountPaid:0,
   }],fixture.u1.id));
  if((await client.query('COMMIT')).command!=='COMMIT')throw new Error('Fixture request rolled back unexpectedly');
 }catch(error){await client.query('ROLLBACK');throw firstQueryError??error;}finally{client.release();}
 const rows=(await pool.query("SELECT status,total_amount::text,gl_journal_entry_id FROM customer_invoices WHERE company_id=$1 AND invoice_number='SYNTHETIC-HISTORICAL-UNAUTHORIZED'",[fixture.companyA])).rows;
 expect(rows,'A refused historical posting must not leave an approved subledger document').toHaveLength(0);
});

it('the actual Sage AR commit refuses its historical boolean until persisted authority exists',async()=>{
 const client=await pool.connect();
 try{
  await client.query('BEGIN');await client.query('SET LOCAL ROLE app_user');
  const claims={sub:fixture.u2.id,company_id:fixture.companyA,role:'authenticated'};
  await client.query("SELECT set_config('request.jwt.claims',$1,true),set_config('app.current_company_id',$2,true)",[JSON.stringify(claims),fixture.companyA]);
  await expect(withControlRequest({client,userId:fixture.u2.id,companyId:fixture.companyA,claims},
   {personId:fixture.u2.id,companyId:fixture.companyA,authMethod:'cookie'},()=>commitARInvoice(fixture.companyA,fixture.u2.id,{
    invoiceNumber:'SYNTHETIC-SAGE-HISTORICAL',customerName:'Synthetic Historical Customer',invoiceDate:'2023-02-28',dueDate:'2023-02-28',subtotal:100,taxAmount:15,totalAmount:115,
   }))).rejects.toThrow('Historical import requires an explicit persisted import authorization');
 }finally{await client.query('ROLLBACK');client.release();}
 expect((await pool.query("SELECT id FROM customer_invoices WHERE company_id=$1 AND invoice_number='SYNTHETIC-SAGE-HISTORICAL'",[fixture.companyA])).rows).toHaveLength(0);
});
