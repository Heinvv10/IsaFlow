import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { request } from '@playwright/test';
import { afterEach, describe, expect, it } from 'vitest';
import { CLOSE_HEADERS, DroppedCallError, healthProbe, trackCall, newCallLog } from '../../e2e/golden-paths/helpers/connectionEvidence';

let server: Server | undefined;
afterEach(() => { server?.close(); server?.closeAllConnections(); server = undefined; });

async function listen(handler: Parameters<typeof createServer>[1]): Promise<{ url: string; sockets: Set<Socket> }> {
  const sockets = new Set<Socket>();
  server = createServer(handler);
  server.on('connection', (s) => sockets.add(s));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sockets };
}

describe('Connection: close on the golden API contexts', () => {
  it('every call opens its own socket, so none is ever a pooled socket the server may have closed', async () => {
    const { url, sockets } = await listen((_req, res) => { res.end('ok'); });
    const ctx = await request.newContext({ baseURL: url, extraHTTPHeaders: CLOSE_HEADERS });
    try {
      for (let i = 0; i < 3; i += 1) await ctx.get('/x');
      expect(sockets.size).toBe(3);
    } finally { await ctx.dispose(); }
  });

  it('without it Playwright pools one socket (the reuse the header removes)', async () => {
    const { url, sockets } = await listen((_req, res) => { res.end('ok'); });
    const ctx = await request.newContext({ baseURL: url });
    try {
      for (let i = 0; i < 3; i += 1) await ctx.get('/x');
      expect(sockets.size).toBe(1);
    } finally { await ctx.dispose(); }
  });
});

describe('trackCall', () => {
  const ok = async () => 'fine';
  const reset = async () => { throw new Error('apiRequestContext.post: read ECONNRESET'); };
  const probe = async () => 'health 200';

  it('passes a result through and records the call', async () => {
    const log = newCallLog();
    expect(await trackCall(log, 'GET', '/a', ok, probe)).toBe('fine');
    expect(log.calls).toBe(1);
  });

  it('turns a dropped connection into a loud error that names the call, the idle gap, the call count and the server probe', async () => {
    const log = newCallLog();
    await trackCall(log, 'GET', '/a', ok, probe);
    log.lastEndedAt -= 6_500; // the previous call ended 6.5 s ago
    const err = await trackCall(log, 'POST', '/api/payroll/runs/1/reopen', reset, probe).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DroppedCallError);
    const msg = (err as Error).message;
    expect(msg).toMatch(/POST \/api\/payroll\/runs\/1\/reopen/);
    expect(msg).toMatch(/ECONNRESET/);
    expect(msg).toMatch(/idle (6[5-9]\d\d|7\d\d\d) ms/);
    expect(msg).toMatch(/call 2 /);
    expect(msg).toMatch(/health 200/);
    expect(msg).toMatch(/Connection: close/);
  });

  it('leaves every other error untouched', async () => {
    const boom = async () => { throw new Error('POST /x → 400: {}'); };
    await expect(trackCall(newCallLog(), 'POST', '/x', boom, probe)).rejects.toThrow('POST /x → 400: {}');
  });

  it.each(['ECONNREFUSED', 'EPIPE', 'socket hang up'])('treats %s as a dropped connection', async (code) => {
    const drop = async () => { throw new Error(`apiRequestContext.get: ${code}`); };
    await expect(trackCall(newCallLog(), 'GET', '/x', drop, probe)).rejects.toBeInstanceOf(DroppedCallError);
  });

  it('measures idle only when nothing else is in flight on the context', async () => {
    const log = newCallLog();
    log.lastEndedAt -= 9_000;
    let release!: () => void;
    const slow = new Promise<string>((resolve) => { release = () => resolve('slow'); });
    const first = trackCall(log, 'GET', '/slow', () => slow, probe);
    const err = await trackCall(log, 'GET', '/b', reset, probe).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/idle 0 ms/);
    release();
    await first;
  });
});

describe('healthProbe', () => {
  it('reports the status of /api/health on the target', async () => {
    const { url } = await listen((req, res) => { res.statusCode = req.url === '/api/health' ? 200 : 404; res.end('x'); });
    expect(await healthProbe(url)()).toBe('health 200');
  });

  it('reports an unreachable server instead of throwing', async () => {
    const { url } = await listen((_req, res) => { res.end('x'); });
    server!.close(); server!.closeAllConnections();
    expect(await healthProbe(url)()).toMatch(/^health unreachable/);
  });
});
