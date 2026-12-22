// @vitest-environment happy-dom
/**
 * The migration reader takes its delimiter from the header line, so what the data rows hold cannot change it.
 * Every case runs as a string and as a File, which is what the wizard pages pass.
 */
import { describe, it, expect } from 'vitest';
import { parseMigrationCsv } from '@/components/accounting/migration/parseMigrationCsv';

const CASES: Array<[string, string, string[], Record<string, string>]> = [
  [
    'comma file with uneven rows and semicolons in the addresses',
    'name,email,phone,vat_number,billing_address,notes\n'
      + 'Acme,a@acme.co.za,011,4001,1 Main; Unit 4; Cape Town,ok\n'
      + 'Beta,b@beta.co.za,012,4002,2 Long; Unit 5; Durban\n'
      + 'Gama,g@gama.co.za,013,4003,3 High; Unit 6; George,ok\n'
      + 'Delt,d@delt.co.za,014,4004,4 Kerk; Unit 7; Paarl\n',
    ['name', 'email', 'phone', 'vat_number', 'billing_address', 'notes'],
    { name: 'Acme', billing_address: '1 Main; Unit 4; Cape Town', notes: 'ok' },
  ],
  [
    'comma file with uneven rows and pipes in the descriptions',
    'supplier,invoice_number,date,amount,description,reference\n'
      + 'Acme,1,2026-01-01,100,Rent | Jan | CPT,x\n'
      + 'Beta,2,2026-01-02,200,Rent | Feb | CPT\n'
      + 'Gama,3,2026-01-03,300,Rent | Mar | CPT,y\n'
      + 'Delt,4,2026-01-04,400,Rent | Apr | CPT\n',
    ['supplier', 'invoice_number', 'date', 'amount', 'description', 'reference'],
    { supplier: 'Acme', description: 'Rent | Jan | CPT', reference: 'x' },
  ],
  ['semicolon file with pipes in the cells', 'name;reference\nAcme|JHB;INV|001\n', ['name', 'reference'],
    { name: 'Acme|JHB', reference: 'INV|001' }],
  ['tab file', 'name\taddress\nAcme\t1 Main, CPT\n', ['name', 'address'], { name: 'Acme', address: '1 Main, CPT' }],
  ['pipe file', 'name|address\nAcme|1 Main, CPT\n', ['name', 'address'], { name: 'Acme', address: '1 Main, CPT' }],
  ['quoted header cells holding delimiters and a newline', 'name;"total, incl, VAT\n(ZAR)"\nAcme;1,50\n',
    ['name', 'total, incl, VAT\n(ZAR)'], { name: 'Acme', 'total, incl, VAT\n(ZAR)': '1,50' }],
  ['byte order mark', '\uFEFFname;email\nAcme;a@acme.co.za\n', ['name', 'email'], { name: 'Acme', email: 'a@acme.co.za' }],
  ['leading blank and comment lines', '\n,,,\n# note; with; marks\nname,email\nAcme,a@acme.co.za\n', ['name', 'email'],
    { name: 'Acme', email: 'a@acme.co.za' }],
  ['single column', 'name\nAcme\nBeta\n', ['name'], { name: 'Acme' }],
];

describe.each([
  ['string', (text: string) => text],
  ['File', (text: string) => new File([text], 'import.csv', { type: 'text/csv' })],
])('parseMigrationCsv delimiter, %s input', (_kind, wrap) => {
  it.each(CASES)('%s', async (_name, text, fields, firstRow) => {
    const parsed = await parseMigrationCsv(wrap(text));
    expect(parsed.fields).toEqual(fields);
    expect(parsed.data[0]).toMatchObject(firstRow);
  });
});
