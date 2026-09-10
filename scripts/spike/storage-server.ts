/**
 * THROWAWAY spike server — never merge.
 *
 * Serves real object bytes on the exact route capturedEvidenceStorage.ts fetches:
 *   GET <SUPABASE_URL>/storage/v1/object/<bucket>/<companyId>/<documentId>
 *
 * Divergence from Supabase, stated plainly: this is plain HTTP on loopback with
 * no auth check, no Kong proxy hop and no TLS. Its per-object latency is a
 * LOWER BOUND on what production pays — M7/M8 wall times are therefore a
 * floor, not a forecast.
 */
import {createServer} from 'node:http';
import {createHash} from 'node:crypto';

// RFC-4122-valid v4 ids: zod 4's uuid() enforces the version and variant
// nibbles, so the fixture cannot use `bbbbbbbb-0000-...` style identifiers.
const COMPANY = 'cccccccc-1111-4111-8111-111111111111';
const PORT = Number(process.env.SPIKE_STORAGE_PORT ?? 34212);

/** Same deterministic bytes the seed's raw_bytes_size promises. */
export function objectBytes(documentId: string): Buffer | null {
  const m = /^bbbbbbbb-0000-4000-8000-(\d{12})$/.exec(documentId);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isInteger(n) || n < 1 || n > 20000) return null;
  const size = 2048 + (n % 32) * 1024;
  const buf = Buffer.alloc(size);
  // Fill from a per-document hash so every object's bytes differ.
  let seed = createHash('sha256').update(documentId).digest();
  for (let off = 0; off < size; off += 32) {
    seed.copy(buf, off, 0, Math.min(32, size - off));
    seed = createHash('sha256').update(seed).digest();
  }
  return buf;
}
export const objectSha = (id: string) => {
  const b = objectBytes(id);
  return b ? createHash('sha256').update(b).digest('hex') : null;
};

if (process.argv[1]?.endsWith('storage-server.ts')) {
  const server = createServer((req, res) => {
    const m = /^\/storage\/v1\/object\/captured-documents\/([^/]+)\/([^/?]+)$/.exec(req.url ?? '');
    if (!m || decodeURIComponent(m[1]!) !== COMPANY) { res.writeHead(404).end(); return; }
    const bytes = objectBytes(decodeURIComponent(m[2]!));
    if (!bytes) { res.writeHead(404).end(); return; }
    res.writeHead(200, {'content-type': 'application/pdf', 'content-length': String(bytes.length)});
    res.end(bytes);
  });
  server.listen(PORT, '127.0.0.1', () => process.stdout.write(`spike storage on 127.0.0.1:${PORT}\n`));
}
