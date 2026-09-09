/**
 * K-077 RED — the IMAP mirror stores a MIME type where the router expects an
 * extension key, so mirrored documents are never extracted.
 *
 * imapMirrorService.ingestAttachment writes
 *   file_type = (att.contentType ?? 'application/octet-stream').toLowerCase()
 * i.e. 'application/pdf'. captureRouterService.fileTypeToMime looks that value
 * up in a table keyed by extension ('pdf', 'jpeg', 'png', ...), misses, and
 * falls back to 'application/octet-stream' — which resolveExtraction rejects as
 * an unsupported mime and returns null for. The event is then marked
 * 'extracted' carrying no extraction at all.
 *
 * pages/api/accounting/capture/upload.ts and whatsAppInboundService both store
 * the extension key, which is why only the mirror path is dark.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { sqlMock, fetchRawBytesMock, extractFromPdfMock, extractFromImageMock } = vi.hoisted(() => ({
  sqlMock: vi.fn(),
  fetchRawBytesMock: vi.fn(),
  extractFromPdfMock: vi.fn(),
  extractFromImageMock: vi.fn(),
}));

vi.mock('@/lib/neon', () => ({ sql: sqlMock }));
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/documentStorage', () => ({ fetchRawBytes: fetchRawBytesMock }));
vi.mock('@/modules/accounting/services/core/ocrService', () => ({
  extractFromPdf: extractFromPdfMock,
  extractFromImage: extractFromImageMock,
}));

import { routeEvent } from '@/modules/accounting/services/capture/captureRouterService';

const COMPANY = 'aaaaaaaa-0000-0000-0000-000000000001';
const EVENT = 'bbbbbbbb-0000-0000-0000-000000000002';
const DOCUMENT = 'cccccccc-0000-0000-0000-000000000003';

const EXTRACTED = {
  documentType: 'invoice',
  vendorName: 'Acme Supplies',
  date: '2026-05-01',
  referenceNumber: 'INV-1',
  totalAmount: 1150,
  vatAmount: 150,
  lineItems: [{ description: 'Widgets', quantity: 1, unitPrice: 1000 }],
};

/** Route every query by the table it touches; the first SELECT feeds file_type. */
function routeSql(fileType: string): void {
  sqlMock.mockImplementation((strings: TemplateStringsArray) => {
    const q = strings.join('?');
    if (q.includes('FROM capture_events ce')) {
      return Promise.resolve([
        { event_id: EVENT, captured_document_id: DOCUMENT, event_status: 'received',
          file_type: fileType, doc_notes: null, doc_status: 'pending' },
      ]);
    }
    return Promise.resolve([]);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchRawBytesMock.mockResolvedValue({ buffer: Buffer.from('%PDF-1.4 fake') });
  extractFromPdfMock.mockResolvedValue(EXTRACTED);
  extractFromImageMock.mockResolvedValue(EXTRACTED);
});

describe('routeEvent — the value the IMAP mirror stores in file_type', () => {
  it('extracts a PDF stored as the MIME type "application/pdf"', async () => {
    routeSql('application/pdf');

    await routeEvent(EVENT, COMPANY);

    // The whole finding: today the router never reaches the extractor for a
    // mirrored document, so this call count is 0.
    expect(extractFromPdfMock).toHaveBeenCalledTimes(1);
  });

  it('extracts a JPEG stored as the MIME type "image/jpeg"', async () => {
    routeSql('image/jpeg');

    await routeEvent(EVENT, COMPANY);

    expect(extractFromImageMock).toHaveBeenCalledTimes(1);
  });

  it('still extracts the extension keys the upload and WhatsApp paths store', async () => {
    routeSql('pdf');

    await routeEvent(EVENT, COMPANY);

    expect(extractFromPdfMock).toHaveBeenCalledTimes(1);
  });

  it('strips a MIME parameter before matching ("application/pdf; charset=binary")', async () => {
    routeSql('application/pdf; charset=binary');

    await routeEvent(EVENT, COMPANY);

    expect(extractFromPdfMock).toHaveBeenCalledTimes(1);
  });

  it('normalises the "image/jpg" alias to image/jpeg for the extractor', async () => {
    routeSql('image/jpg');

    await routeEvent(EVENT, COMPANY);

    expect(extractFromImageMock).toHaveBeenCalledWith(expect.any(Buffer), 'image/jpeg');
  });

  it('marks a genuinely unsupported file type failed rather than extracted', async () => {
    routeSql('application/msword');

    await routeEvent(EVENT, COMPANY);

    expect(extractFromPdfMock).not.toHaveBeenCalled();
    expect(extractFromImageMock).not.toHaveBeenCalled();
    const statuses = sqlMock.mock.calls
      .map((c) => String((c[0] as TemplateStringsArray).join('?')))
      .filter((q) => q.includes('UPDATE capture_events'));
    expect(statuses.some((q) => q.includes("status = 'failed'"))).toBe(true);
    expect(statuses.some((q) => q.includes("status = 'extracted'"))).toBe(false);
  });

  it('scopes every write to the acting company', async () => {
    routeSql('application/pdf');

    await routeEvent(EVENT, COMPANY);

    const writes = sqlMock.mock.calls.filter((c) =>
      String((c[0] as TemplateStringsArray).join('?')).startsWith('\n    UPDATE'),
    );
    expect(writes.length).toBeGreaterThan(0);
    for (const call of writes) {
      expect(call.slice(1)).toContain(COMPANY);
    }
  });

  it('writes the extraction back to captured_documents for a mirrored PDF', async () => {
    routeSql('application/pdf');

    await routeEvent(EVENT, COMPANY);

    const wroteExtraction = sqlMock.mock.calls.some(
      (c) => String((c[0] as TemplateStringsArray).join('?')).includes('SET extracted_data'),
    );
    expect(wroteExtraction).toBe(true);
  });
});
