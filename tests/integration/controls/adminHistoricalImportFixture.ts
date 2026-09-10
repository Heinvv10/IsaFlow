import {createServer} from 'node:http';
import {randomBytes,randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {SignJWT} from 'jose';
import {apiResolver} from 'next/dist/server/api-utils/node/api-resolver';
import {fixtureConfigFromEnv} from '../../../scripts/forensic/fixture-bootstrap';
import {provisionForensicFixture,validateFixtureTarget} from '../forensic-fixture';
export async function adminHistoricalImportFixture(){
 const config=fixtureConfigFromEnv(process.env),target=validateFixtureTarget(config);
 const adminUrl=new URL(target.connectionString);adminUrl.searchParams.set('options','-c role=platform_admin');
 const jwtKey=randomBytes(32).toString('hex'),csrf=randomBytes(32).toString('hex');
 process.env.DATABASE_URL=target.connectionString;process.env.PLATFORM_ADMIN_DATABASE_URL=adminUrl.toString();
 process.env.DATABASE_SSL='disable';process.env.JWT_SECRET=jwtKey;
 const pool=new Pool({connectionString:target.connectionString,ssl:false,max:2});
 const probe=new Pool({connectionString:adminUrl.toString(),ssl:false,max:1});
 let server:ReturnType<typeof createServer>|undefined,closed=false;
 async function close(){if(closed)return;closed=true;
  const results=await Promise.allSettled([pool.end(),probe.end(),
   import('@/lib/auth/withPlatformAdmin.pools').then(async m=>{await Promise.all([m.getAppPool().end(),m.getPlatformAdminPool().end()]);}),
   import('@/lib/neon').then(m=>m.getPoolForTests().end()),
   Promise.resolve().then(()=>{if(!server?.listening)return;return new Promise<void>((resolve,reject)=>{server!.close(e=>e?reject(e):resolve());server!.closeAllConnections();});})]);
  const failed=results.filter((r):r is PromiseRejectedResult=>r.status==='rejected');if(failed.length)throw new AggregateError(failed.map(r=>r.reason),'Admin fixture cleanup failed');
 }
 try{
  const role=(await probe.query("SELECT current_user AS name,rolbypassrls FROM pg_roles WHERE rolname=current_user")).rows[0];
  if(role?.name!=='platform_admin'||role.rolbypassrls!==true)throw new Error('Fixture needs existing platform_admin BYPASSRLS role');
  const f=await provisionForensicFixture(config),admin=randomUUID(),customer=randomUUID(),supplier=randomUUID();
  await pool.query("INSERT INTO users(id,email,role,is_active,status) VALUES($1,$2,'super_admin',true,'active')",[admin,`${admin}@forensic.invalid`]);
  await pool.query("INSERT INTO customers(id,company_id,name) VALUES($1,$2,'Synthetic admin customer')",[customer,f.companyA]);
  await pool.query("INSERT INTO suppliers(id,company_id,name) VALUES($1,$2,'Synthetic admin supplier')",[supplier,f.companyA]);
  await pool.query("INSERT INTO fiscal_periods(company_id,period_name,period_number,fiscal_year,start_date,end_date,status) VALUES($1,'Historical November',11,2023,'2023-11-01','2023-11-30','closed')",[f.companyA]);
  for(const [subtype,type] of Object.entries({receivable:'asset',default_revenue:'revenue',vat_output:'liability',payable:'liability',default_expense:'expense',vat_input:'asset',bank:'asset'})){
   const id=randomUUID();await pool.query("INSERT INTO gl_accounts(id,company_id,account_code,account_name,account_type,account_subtype,normal_balance,is_active,is_system_account) VALUES($1,$2,left($1::uuid::text,12),$3,$4,$3,$5,true,true)",[id,f.companyA,subtype,type,['liability','revenue'].includes(type)?'credit':'debit']);
  }
  const handler=(await import('../../../pages/api/admin/migration/sage-commit')).default;
  server=createServer((req,res)=>{void apiResolver(req,res,{}, {default:handler},{previewModeId:'synthetic',previewModeEncryptionKey:'synthetic',previewModeSigningKey:'synthetic'},true,false,req.url).catch(()=>{if(!res.headersSent)res.statusCode=500;res.end('Synthetic admin route failure');});});
  await new Promise<void>((resolve,reject)=>{server!.once('error',reject);server!.listen(0,'127.0.0.1',()=>{server!.removeListener('error',reject);resolve();});});
  const address=server.address();if(!address||typeof address==='string')throw new Error('Admin fixture listener unavailable');
  async function request(pulled:Record<string,unknown>,options:{person?:string;csrf?:boolean;adminHeader?:boolean;companyId?:string}={}){
   const token=await new SignJWT({role:'authenticated',aal:'aal2'}).setProtectedHeader({alg:'HS256'}).setSubject(options.person??admin).setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode(jwtKey));
   const response=await fetch(`http://127.0.0.1:${address.port}/api/admin/migration/sage-commit`,{method:'POST',signal:AbortSignal.timeout(15000),headers:{'content-type':'application/json',cookie:`sb-access-token=${token}; isaflow_csrf=${csrf}`,'x-csrf-token':options.csrf===false?'invalid':csrf,...(options.adminHeader===false?{}:{'x-admin-request':'true'})},body:JSON.stringify({companyId:options.companyId??f.companyA,pulled})});
   return{status:response.status,body:await response.json()};
  }
  async function state(){const result:Record<string,unknown>={};
   for(const table of ['customer_invoices','supplier_invoices','gl_journal_entries','gl_journal_lines','control_operation_effects'])result[table]=(await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t WHERE company_id=$1 ORDER BY id`,[f.companyA])).rows;
   for(const [table,parent,column] of [['customer_invoice_items','customer_invoices','invoice_id'],['supplier_invoice_items','supplier_invoices','supplier_invoice_id']])result[table]=(await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t JOIN ${parent} p ON p.id=t.${column} WHERE p.company_id=$1 ORDER BY t.id`,[f.companyA])).rows;
   return result;
  }
  return{f,pool,admin,customer,supplier,request,state,close};
 }catch(error){try{await close();}catch(cleanup){throw new AggregateError([error,cleanup],'Admin fixture setup failed');}throw error;}
}
