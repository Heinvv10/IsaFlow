// However a handler answers, a request with a key gets on the wire what one without a key gets; and an answer that
// cannot be stored is replaced by the error answer. Real HTTP through Next's own res helpers, inside a held end as
// withAuth's.
import http from 'node:http';
import type { NextApiRequest, NextApiResponse } from 'next';
import { apiResolver } from 'next/dist/server/api-utils/node/api-resolver';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ storeError: null as Error | null, noClaim: false }));
vi.mock('@/lib/neon', () => ({
  sql: async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('pg_settings')) return [{ prev: 0 }];
    if (text.includes('INSERT INTO http_idempotency_keys')) return [{ id: 'claim' }];
    if (!text.includes('WHERE id = ?::UUID AND company_id')) return [];
    if (db.storeError && text.trim().startsWith('UPDATE')) throw db.storeError;
    return db.noClaim ? [] : [{ id: 'claim' }];
  },
}));

import { deferEnd, replayEnd } from '@/lib/auth/deferredEnd';
import { withHttpIdempotency } from '@/lib/idempotency/withHttpIdempotency';

type Answer = (res: NextApiResponse) => void;
const ANSWERS: Record<string, Answer> = {
  'json': (res) => { res.status(201).json({ made: true }); },
  'a refusal by json': (res) => { res.status(409).json({ refused: true }); },
  'send, a string': (res) => { res.status(200).send('text'); },
  'send, an object': (res) => { res.status(200).send({ sent: true }); },
  'send, bytes': (res) => { res.status(200).send(Buffer.from('bytes')); },
  'end with a body': (res) => { res.status(200).end('ended'); },
  'status 204 and end': (res) => { res.status(204).end(); },
  'written in parts': (res) => { res.status(200); res.write('one '); res.write('two'); res.end(); },
  'json, then end again': (res) => { res.status(201).json({ made: true }); res.end(); },
  'json twice': (res) => { res.status(201).json({ first: 'the longer answer' }); res.json({ n: 2 }); },
  // The later call must be the shorter one, or the client waits for bytes that never come, key or no key.
  'end, then json': (res) => { res.status(200).end('the answer that ended first'); res.json({ n: 2 }); },
};

let server: http.Server;
let base = '';
beforeAll(async () => {
  server = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url!.slice(1));
    const route = withHttpIdempotency('unit', (_req, out) => ANSWERS[name]!(out));
    const resolver = async (request: NextApiRequest, response: NextApiResponse) => {
      Object.assign(request, { companyId: 'company', user: { id: 'user' } });
      const outer = deferEnd(response); // as withAuth, which replays after COMMIT
      try {
        await route(request, response);
      } catch {
        response.status(500).json({ error: 'from outside' }); // as withErrorHandler
      }
      replayEnd(response, outer, { source: 'test' });
    };
    void apiResolver(req, res, {}, { default: resolver }, {} as never, false);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
});
afterAll(() => { server.closeAllConnections(); server.close(); });

async function ask(name: string, keyed: boolean) {
  const res = await fetch(base + encodeURIComponent(name), {
    method: 'POST', signal: AbortSignal.timeout(3_000), headers: keyed ? { 'idempotency-key': crypto.randomUUID() } : {},
  });
  return {
    status: res.status, type: res.headers.get('content-type'), length: res.headers.get('content-length'),
    body: await res.text(),
  };
}

describe('an answer under a key', () => {
  it.each(Object.keys(ANSWERS))('%s: the same on the wire as without a key', async (name) => {
    expect(await ask(name, true)).toEqual(await ask(name, false));
  });

  it.each(['json', 'json twice'])('%s, and storing it fails: the error answer arrives alone and whole', async (name) => {
    for (const fault of [{ storeError: new Error('database') }, { noClaim: true }]) {
      Object.assign(db, fault);
      expect(await ask(name, true)).toMatchObject({ status: 500, body: '{"error":"from outside"}' });
      Object.assign(db, { storeError: null, noClaim: false });
    }
  });
});
