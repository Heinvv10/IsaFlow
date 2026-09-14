// R-088. The same receipt uploaded twice posted once per upload.
//
// Each upload is a new `captured_documents` row, so the K-072 posting claim and
// the R-058 row locks — which stop a double-click on ONE document — never meet
// the copy. Measured by the K-072 round-23 reviewer: one slip uploaded three
// times posted three journals, a R3 450 bank credit for a R1 150 receipt. No
// marker rule (COPY / REPRINT) can close it: the copy is byte-identical.
//
// The identity is the content hash every ingest path records
// (`raw_bytes_sha256`). The legacy `document-capture` upload — the one that
// feeds `receipt-to-journal` and `ai-invoice-pipeline` — recorded none, so it
// is exercised end-to-end below through the real multipart route.
//
// Every case asserts the LEDGER outcome, on every route that turns a captured
// document into a journal, a supplier invoice or an expense claim, in both
// directions: a copy is refused, and a document that is not a posted copy still
// posts.
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { assertDisposable } from './mfa-impersonation-postgres.helpers';
import { PNG } from './r075-route-event.helpers';
import {
  capturePost, freshHash, journalIdOf, message, outputsOf, pipeline, postExpense,
  journalAction, purgeR088, receiptToJournal, seedDoc, seedEvent, seedR088, slip,
  type R088Fixture,
} from './helpers/r088Fixture';

// Holds ONE request between its claim and its COMMIT, so a second request can
// be started inside that window — the interleave the content lock closes.
// Intercepts the real `sql` call, not a replay (same technique as
// r058-capture-router-post-race.int.test.ts).
const gate = vi.hoisted(() => ({
  documentId: null as string | null,
  reached: null as (() => void) | null,
  release: null as Promise<void> | null,
}));
vi.mock('@/lib/neon', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/neon')>();
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const isClaim = /SET posted_at = NOW\(\)/.test(strings.join(' '));
    if (!gate.documentId || !isClaim || !values.includes(gate.documentId)) {
      return original.sql(strings, ...values);
    }
    gate.documentId = null;
    return Promise.resolve(original.sql(strings, ...values)).then(async (rows) => {
      gate.reached?.();
      await gate.release;
      return rows;
    });
  };
  // Keep `sql.transaction` & co. — `createJournalEntry` calls them.
  return { ...original, sql: Object.assign(sql, original.sql) };
});

// The OCR is not what is under test; what the route does with the bytes is.
vi.mock('@/modules/accounting/services/core/ocrService', () => ({
  extractFromPdf: vi.fn(),
  extractFromImage: vi.fn(async () => slip(1150, 'R088-UPLOAD')),
}));

assertDisposable();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const otherCompany = crypto.randomUUID();
let fx: R088Fixture;

async function legacyUpload(): Promise<{ status: number; id: string }> {
  const { default: route } = await import('../../pages/api/accounting/document-capture');
  const boundary = '----fixtureR088';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slip.png"\r\n`
      + 'Content-Type: image/png\r\n\r\n'), PNG, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const csrf = 'disposable-postgres-workflow-csrf-0123456789';
  const cookies = { 'sb-access-token': fx.token, active_company_id: fx.company, isaflow_csrf: csrf };
  const req = Object.assign(Readable.from([body]), {
    method: 'POST', url: '/api/accounting/document-capture', cookies, query: {},
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(body.length),
      cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; '), 'x-csrf-token': csrf,
    },
    socket: { remoteAddress: fx.clientIp },
  });
  const res = {
    statusCode: 200, body: undefined as unknown, headersSent: false,
    status(code: number) { this.statusCode = code; return this; },
    setHeader() { return this; }, getHeader() { return undefined; },
    json(b: unknown) { this.body = b; return this; }, end() { return this; },
  };
  await route(req as never, res as never);
  const doc = (res.body as { data?: { document?: { id?: string } } }).data?.document;
  return { status: res.statusCode, id: String(doc?.id) };
}

async function hashOf(documentId: string): Promise<string | null> {
  return (await pool.query('SELECT raw_bytes_sha256 FROM captured_documents WHERE id=$1', [documentId]))
    .rows[0]?.raw_bytes_sha256 ?? null;
}

beforeAll(async () => {
  fx = await seedR088(pool);
  await pool.query("INSERT INTO companies(id,name) VALUES($1,'R088 other tenant')", [otherCompany]);
  // The same person in BOTH companies — a bookkeeper serving two clients — so
  // RLS admits the other tenant's rows and only the lookup's own company_id
  // predicate keeps them apart (with a single membership RLS alone hides them).
  await pool.query("INSERT INTO company_users(company_id,user_id,role) VALUES($1,$2,'admin')",
    [otherCompany, fx.admin]);
});

afterAll(async () => {
  try { await purgeR088(pool, [fx.company, otherCompany], [fx.admin]); } finally { await pool.end(); }
}, 60_000);

describe('R-088 the legacy upload records what it received', () => {
  it('stamps the sha256 of the uploaded bytes, and the copy refuses to post', async () => {
    const first = await legacyUpload();
    const second = await legacyUpload();
    expect([first.status, second.status]).toEqual([201, 201]);
    const expected = createHash('sha256').update(PNG).digest('hex');
    expect(await hashOf(first.id)).toBe(expected);
    expect(await hashOf(second.id)).toBe(expected);

    expect((await receiptToJournal(fx, first.id)).state.statusCode).toBe(200);
    const copy = await receiptToJournal(fx, second.id);
    expect(copy.state.statusCode).toBe(400);
    expect(message(copy)).toContain(first.id);
    expect(await outputsOf(fx, second.id)).toEqual({ journals: 0, invoices: 0, claims: 0 });
  });
});

describe('R-088 a posted copy is refused on every posting route', () => {
  it('capture post (supplier invoice) refuses a copy already turned into a journal', async () => {
    const hash = freshHash();
    const original = await seedDoc(fx, hash, slip(1210, 'R088-A'));
    const copy = await seedDoc(fx, hash, slip(1210, 'R088-A'));
    expect((await receiptToJournal(fx, original)).state.statusCode).toBe(200);

    // No supplier invoice exists, so `decide()`'s duplicate step has nothing
    // to find: only the content identity can stop this one.
    const refused = await capturePost(fx, await seedEvent(fx, copy));
    expect(refused.state.statusCode).toBe(400);
    expect(message(refused)).toContain(original);
    expect(await outputsOf(fx, copy)).toEqual({ journals: 0, invoices: 0, claims: 0 });
  });

  it('ai-invoice-pipeline refuses a copy already posted as petty cash', async () => {
    const hash = freshHash();
    const original = await seedDoc(fx, hash, slip(1320, 'R088-B'));
    const copy = await seedDoc(fx, hash, slip(1320, 'R088-B'));
    expect((await postExpense(fx, await seedEvent(fx, original))).state.statusCode).toBe(200);

    const refused = await pipeline(fx, copy);
    expect(refused.state.statusCode).toBe(400);
    expect(message(refused)).toContain(original);
    expect(await outputsOf(fx, copy)).toEqual({ journals: 0, invoices: 0, claims: 0 });
  });

  it('post-expense refuses a copy on both branches — claim and petty cash', async () => {
    const hash = freshHash();
    const original = await seedDoc(fx, hash, slip(1430, 'R088-C'));
    const asClaim = await seedDoc(fx, hash, slip(1430, 'R088-C'));
    const asJournal = await seedDoc(fx, hash, slip(1430, 'R088-C'));
    expect((await pipeline(fx, original)).state.statusCode).toBe(200);

    const claim = await postExpense(fx, await seedEvent(fx, asClaim), { employeeId: fx.employee });
    const journal = await postExpense(fx, await seedEvent(fx, asJournal));
    expect([claim.state.statusCode, journal.state.statusCode]).toEqual([400, 400]);
    expect(message(claim)).toContain(original);
    expect(await outputsOf(fx, asClaim)).toEqual({ journals: 0, invoices: 0, claims: 0 });
    expect(await outputsOf(fx, asJournal)).toEqual({ journals: 0, invoices: 0, claims: 0 });
  });

  it('two copies posted CONCURRENTLY book one journal, not two', async () => {
    const hash = freshHash();
    const a = await seedDoc(fx, hash, slip(1540, 'R088-D'));
    const b = await seedDoc(fx, hash, slip(1540, 'R088-D'));
    let release!: () => void;
    gate.release = new Promise<void>((r) => { release = r; });
    const reached = new Promise<void>((r) => { gate.reached = r; });
    gate.documentId = a;

    const first = receiptToJournal(fx, a);
    await reached; // `a` is claimed and NOT committed: a lookup now cannot see it
    const second = receiptToJournal(fx, b);
    // Unserialised, `b` passes its copy check and posts inside this window.
    setTimeout(release, 500);
    const [one, two] = await Promise.all([first, second]);

    expect([one.state.statusCode, two.state.statusCode]).toEqual([200, 400]);
    expect(message(two)).toContain(a);
    expect((await outputsOf(fx, a)).journals + (await outputsOf(fx, b)).journals).toBe(1);
  }, 30_000);
});

describe('R-088 the guard fails in neither direction', () => {
  it('a different slip with the same figures still posts — a genuine repeat purchase', async () => {
    const first = await seedDoc(fx, freshHash(), slip(1650, 'R088-E'));
    const second = await seedDoc(fx, freshHash(), slip(1650, 'R088-E'));
    expect((await receiptToJournal(fx, first)).state.statusCode).toBe(200);
    expect((await receiptToJournal(fx, second)).state.statusCode).toBe(200);
  });

  it('another tenant posting the same bytes does not block this one', async () => {
    const hash = freshHash();
    await seedDoc(fx, hash, slip(1760, 'R088-F'), { company: otherCompany, postedAt: true });
    const mine = await seedDoc(fx, hash, slip(1760, 'R088-F'));
    expect((await receiptToJournal(fx, mine)).state.statusCode).toBe(200);
  });

  it('an unposted original does not block its copy — whichever posts second is refused', async () => {
    const hash = freshHash();
    const original = await seedDoc(fx, hash, slip(1870, 'R088-G'));
    const copy = await seedDoc(fx, hash, slip(1870, 'R088-G'));
    expect((await receiptToJournal(fx, copy)).state.statusCode).toBe(200);
    const refused = await receiptToJournal(fx, original);
    expect(refused.state.statusCode).toBe(400);
    expect(message(refused)).toContain(copy);
  });

  it('a copy posts once the original is reversed — reversal hands the content back', async () => {
    const hash = freshHash();
    const original = await seedDoc(fx, hash, slip(1980, 'R088-H'));
    const copy = await seedDoc(fx, hash, slip(1980, 'R088-H'));
    expect((await receiptToJournal(fx, original)).state.statusCode).toBe(200);
    // A draft cannot be reversed; post it the way a person would first.
    const journal = await journalIdOf(fx, original);
    expect((await journalAction(fx, journal, 'post')).state.statusCode).toBe(200);
    expect((await journalAction(fx, journal, 'reverse')).state.statusCode).toBe(200);
    expect((await receiptToJournal(fx, copy)).state.statusCode).toBe(200);
  });

  it('documents with no recorded hash are not each other\'s copies', async () => {
    const a = await seedDoc(fx, null, slip(2090, 'R088-I'));
    const b = await seedDoc(fx, null, slip(2090, 'R088-I'));
    expect((await receiptToJournal(fx, a)).state.statusCode).toBe(200);
    expect((await receiptToJournal(fx, b)).state.statusCode).toBe(200);
  });
});
