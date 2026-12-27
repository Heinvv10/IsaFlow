import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import { request, type APIRequestContext, type Route } from '@playwright/test';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { CLOSE_HEADERS, DroppedCallError, fetchRoute, healthProbe, trackCall, newCallLog } from '../../e2e/golden-paths/helpers/connectionEvidence';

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

/**
 * The parts of a Route that fetchRoute uses, over a real APIRequestContext: `route.fetch` sends through the same code
 * and the same keep-alive pool.
 */
function routeOver(ctx: APIRequestContext, url: string, headers: Record<string, string> = {}): Route {
  return {
    request: () => ({ headers: () => headers }),
    fetch: (options: Parameters<APIRequestContext['fetch']>[1]) => ctx.fetch(url, options),
  } as unknown as Route;
}

describe('fetchRoute', () => {
  async function seen(headers: Record<string, string>, options?: Parameters<typeof fetchRoute>[1]) {
    const { url } = await listen((req, res) => { res.end(JSON.stringify(req.headers)); });
    const ctx = await request.newContext();
    try {
      return await (await fetchRoute(routeOver(ctx, url, headers), options)).json() as Record<string, string>;
    } finally { await ctx.dispose(); }
  }

  it('adds Connection: close to the headers of the request, keeping them', async () => {
    expect(await seen({ 'x-own': 'kept', accept: 'text/plain' })).toMatchObject({ 'x-own': 'kept', accept: 'text/plain', connection: 'close' });
  });

  it('adds it to headers the caller passes, which still replace the request\'s own', async () => {
    const got = await seen({ 'x-own': 'replaced' }, { headers: { host: 'admin.example.invalid', connection: 'keep-alive' } });
    expect(got).toMatchObject({ host: 'admin.example.invalid', connection: 'close' });
    expect(got['x-own']).toBeUndefined();
  });

  it('passes the other options through and adds none (no retry, no longer time limit)', async () => {
    let got: unknown;
    const route = { request: () => ({ headers: () => ({}) }), fetch: async (o: unknown) => { got = o; } } as unknown as Route;
    await fetchRoute(route, { maxRedirects: 0 });
    expect(got).toEqual({ maxRedirects: 0, headers: CLOSE_HEADERS });
  });

  it('leaves no socket behind for the next call', async () => {
    const { url, sockets } = await listen((_req, res) => { res.end('ok'); });
    const ctx = await request.newContext();
    try {
      for (let i = 0; i < 3; i += 1) await fetchRoute(routeOver(ctx, url));
      expect(sockets.size).toBe(3);
    } finally { await ctx.dispose(); }
  });

  it('a dropped call still fails and is not re-sent', async () => {
    let calls = 0;
    const { url } = await listen((req) => { calls += 1; req.socket.destroy(); });
    const ctx = await request.newContext();
    try {
      await expect(fetchRoute(routeOver(ctx, url))).rejects.toThrow(/socket hang up|ECONNRESET/);
      expect(calls).toBe(1);
    } finally { await ctx.dispose(); }
  });
});

/**
 * Lines that call `.fetch` on anything but a request context (`request.fetch`, `page.request.fetch`): a route's fetch,
 * whatever the route is called. Read as syntax, so a comment does not count.
 */
function bareRouteFetches(src: string): number[] {
  const file = ts.createSourceFile('e2e.ts', src, ts.ScriptTarget.Latest, true);
  const hits: number[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'fetch'
      && !/(^|\.)request$/.test(node.expression.expression.getText())) {
      hits.push(file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hits;
}

describe('every e2e route.fetch goes through fetchRoute', () => {
  const E2E = path.resolve(__dirname, '../../e2e');
  const HELPER = 'golden-paths/helpers/connectionEvidence.ts';
  const files = (readdirSync(E2E, { recursive: true }) as string[])
    .map((f) => f.split(path.sep).join('/'))
    .filter((f) => /\.[cm]?[jt]sx?$/.test(f) && !f.includes('node_modules/'));

  it('has no bare route.fetch outside the helper', () => {
    expect(files).toContain(HELPER);
    const found = files.flatMap((f) => bareRouteFetches(readFileSync(path.join(E2E, f), 'utf8')).map((line) => `${f}:${line}`));
    expect(found.filter((f) => !f.startsWith(`${HELPER}:`)), `use fetchRoute(route, options) from ${HELPER}`).toEqual([]);
    expect(found).toHaveLength(1);
  });

  it('sees a route under any name, and not a request context or a comment', () => {
    expect(bareRouteFetches('await route.fetch();\nawait r.fetch({ url });\n// route.fetch()\nawait page.request.fetch(u);\nawait fetch(u);')).toEqual([1, 2]);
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
