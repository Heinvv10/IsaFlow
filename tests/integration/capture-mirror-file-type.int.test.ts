/**
 * K-077 real-DB proof — the IMAP mirror must write captured_documents.file_type
 * in the form the capture router reads, and the router must extract the MIME
 * form that mirrored rows already carry.
 *
 * IMAP transport, object storage and the VLM are stubbed; every capture_events /
 * captured_documents write below is real SQL against the disposable schema.
 */
import crypto from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';

const PDF = Buffer.from('%PDF-1.4 mirror fixture');

vi.mock('@/lib/supabaseStorage', () => ({
  CAPTURED_DOCS_BUCKET: 'disposable-captured-documents',
  uploadCapturedDocument: async (companyId: string, documentId: string) => ({
    bucket: 'disposable-captured-documents', path: `${companyId}/${documentId}`,
  }),
  downloadCapturedDocument: async () => PDF,
}));
vi.mock('@/lib/encryption', () => ({ decrypt: (v: string) => v, encrypt: (v: string) => v }));
vi.mock('@/modules/accounting/services/core/ocrService', () => ({
  extractFromPdf: async () => ({
    documentType: 'invoice', vendorName: 'Mirror Supplier', date: '2026-05-01',
    referenceNumber: 'MIR-1', totalAmount: 1150, vatAmount: 150,
    lineItems: [{ description: 'Widgets', quantity: 1, unitPrice: 1000 }],
  }),
  extractFromImage: async () => null,
}));
vi.mock('mailparser', () => ({
  simpleParser: async () => ({
    from: { text: 'billing@supplier.test' },
    subject: 'Invoice MIR-1',
    attachments: [{
      contentType: 'application/pdf', filename: 'invoice.pdf', content: PDF, size: PDF.length,
    }],
  }),
}));
vi.mock('imapflow', () => ({
  ImapFlow: class {
    async connect(): Promise<void> { /* stubbed transport */ }
    async getMailboxLock(): Promise<{ release: () => void }> { return { release: () => undefined }; }
    async *fetch(): AsyncGenerator<unknown> {
      yield { uid: 11, size: PDF.length, envelope: { subject: 'Invoice MIR-1', from: [{ address: 'billing@supplier.test' }] } };
    }
    async fetchOne(): Promise<{ source: Buffer; uid: number }> { return { source: PDF, uid: 11 }; }
    async logout(): Promise<void> { /* stubbed transport */ }
    on(): void { /* stubbed transport */ }
  },
}));

assertDisposable();

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const company = crypto.randomUUID();
const otherCompany = crypto.randomUUID();
const companies = [company, otherCompany];
const connectionId = crypto.randomUUID();
const legacyDocId = crypto.randomUUID();
const otherDocId = crypto.randomUUID();
const legacyEventId = crypto.randomUUID();
const otherEventId = crypto.randomUUID();

beforeAll(async () => {
  await pool.query('INSERT INTO companies(id,name) VALUES($1,$2),($3,$4)',
    [company, 'Mirror fixture', otherCompany, 'Mirror bystander']);
  await pool.query(
    `INSERT INTO imap_mirror_connections
       (id,company_id,provider,display_name,account_email,imap_host,imap_port,imap_username,imap_password_enc)
     VALUES ($1,$2,'imap','Finance','finance@fixture.test','imap.fixture.test',993,'finance','pw')`,
    [connectionId, company]);
});

afterAll(async () => {
  try {
    await pool.query('DELETE FROM imap_mirror_scan_log WHERE company_id=ANY($1::uuid[])', [companies]);
    await pool.query('DELETE FROM capture_events WHERE company_id=ANY($1::uuid[])', [companies]);
    await pool.query('DELETE FROM captured_documents WHERE company_id=ANY($1::uuid[])', [companies]);
    await pool.query('DELETE FROM capture_inboxes WHERE company_id=ANY($1::uuid[])', [companies]);
    await pool.query('DELETE FROM imap_mirror_connections WHERE company_id=ANY($1::uuid[])', [companies]);
    await pool.query('DELETE FROM companies WHERE id=ANY($1::uuid[])', [companies]);
  } finally {
    await pool.end();
  }
});

function connection(): import('@/modules/accounting/services/capture/imapMirrorService').MirrorConnection {
  return {
    id: connectionId, companyId: company, provider: 'imap',
    accountEmail: 'finance@fixture.test', folder: 'INBOX', scanCursor: {},
    allowedSenders: [], deniedSenders: [],
    imapHost: 'imap.fixture.test', imapPort: 993, imapUseTls: true,
    imapUsername: 'finance', imapPasswordEnc: 'pw', oauthRefreshTokenEnc: null,
  };
}

/** routeEvent is fired and forgotten by the mirror — wait for the row to settle. */
async function waitForStatus(eventId: string): Promise<string> {
  for (let i = 0; i < 50; i += 1) {
    const { rows } = await pool.query('SELECT status FROM capture_events WHERE id=$1', [eventId]);
    const status = rows[0]?.status as string | undefined;
    if (status && status !== 'received' && status !== 'extracting') return status;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`capture event ${eventId} never left the extracting state`);
}

it('writes the extension key the router reads, and extracts the document', async () => {
  const { scanConnection } = await import('@/modules/accounting/services/capture/imapMirrorService');

  const result = await scanConnection(connection());

  expect(result.ingested).toBe(1);
  const { rows } = await pool.query(
    `SELECT cd.file_type, cd.vendor_name, cd.extracted_data, ce.id AS event_id
     FROM captured_documents cd
     JOIN capture_events ce ON ce.captured_document_id = cd.id AND ce.company_id = cd.company_id
     WHERE cd.company_id = $1`, [company]);
  expect(rows).toHaveLength(1);
  expect(rows[0].file_type).toBe('pdf');

  expect(await waitForStatus(rows[0].event_id as string)).toBe('extracted');
  const after = await pool.query('SELECT vendor_name, extracted_data FROM captured_documents WHERE company_id=$1', [company]);
  expect(after.rows[0].vendor_name).toBe('Mirror Supplier');
  expect(after.rows[0].extracted_data).not.toBeNull();
});

it('extracts a legacy mirror row that already carries the MIME in file_type', async () => {
  const { routeEvent } = await import('@/modules/accounting/services/capture/captureRouterService');

  // Both companies hold the identical historical row; only one is routed.
  for (const [c, d, e] of [[company, legacyDocId, legacyEventId], [otherCompany, otherDocId, otherEventId]]) {
    await pool.query(
      `INSERT INTO captured_documents(id,company_id,file_name,file_type,file_size,status,storage_bucket,storage_path)
       VALUES($1,$2,'legacy.pdf','application/pdf',$3,'pending','disposable-captured-documents',$4)`,
      [d, c, PDF.length, `${c}/${d}`]);
    await pool.query(
      `INSERT INTO capture_events(id,company_id,channel,status,captured_document_id)
       VALUES($1,$2,'imap_mirror','received',$3)`, [e, c, d]);
  }

  await routeEvent(legacyEventId, company);

  const mine = await pool.query(
    `SELECT cd.extracted_data, cd.vendor_name, ce.status FROM captured_documents cd
     JOIN capture_events ce ON ce.captured_document_id = cd.id WHERE cd.id=$1`, [legacyDocId]);
  expect(mine.rows[0].status).toBe('extracted');
  expect(mine.rows[0].vendor_name).toBe('Mirror Supplier');

  const bystander = await pool.query(
    `SELECT cd.extracted_data, cd.vendor_name, ce.status FROM captured_documents cd
     JOIN capture_events ce ON ce.captured_document_id = cd.id WHERE cd.id=$1`, [otherDocId]);
  expect(bystander.rows[0].status).toBe('received');
  expect(bystander.rows[0].vendor_name).toBeNull();
  expect(bystander.rows[0].extracted_data).toEqual({});
});

it('marks an unsupported file type failed instead of silently extracted', async () => {
  const { routeEvent } = await import('@/modules/accounting/services/capture/captureRouterService');
  const docId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO captured_documents(id,company_id,file_name,file_type,file_size,status)
     VALUES($1,$2,'notes.docx','application/msword',10,'pending')`, [docId, company]);
  await pool.query(
    `INSERT INTO capture_events(id,company_id,channel,status,captured_document_id)
     VALUES($1,$2,'imap_mirror','received',$3)`, [eventId, company, docId]);

  await routeEvent(eventId, company);

  const { rows } = await pool.query('SELECT status, error FROM capture_events WHERE id=$1', [eventId]);
  expect(rows[0].status).toBe('failed');
  expect(rows[0].error).toContain('application/msword');
});
