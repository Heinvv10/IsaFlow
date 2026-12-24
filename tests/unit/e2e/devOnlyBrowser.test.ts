/**
 * devOnlyBrowserArgs in a real Chromium: the other server never sees a connection. Both servers are throwaway ones on
 * free dev ports. Runs in `browser-tests` (VELO_MACHINE_FILES in vitest.print.config.ts), whose guard wants the hinting flag.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BAD_PORTS } from '../../../scripts/ci/golden-free-port';
import { devOnlyBrowserArgs } from '../../e2e/helpers/devTarget';

const FLAGS = ['--no-sandbox', '--font-render-hinting=none'];
const servers: Server[] = [];
async function listen(server: Server): Promise<number> {
  servers.push(server);
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = 3200 + Math.floor(Math.random() * 600);
    if (BAD_PORTS.has(port)) continue;
    const listening = await new Promise<boolean>((resolve) => {
      const failed = (): void => resolve(false);
      server.once('error', failed);
      server.listen(port, '127.0.0.1', () => { server.off('error', failed); resolve(true); });
    });
    if (listening) return (server.address() as AddressInfo).port;
  }
  throw new Error('no free dev port for the probe server');
}

let dev = '';
let other = 0;
let reached = 0;
let guarded: Browser;
let open: Browser;

beforeAll(async () => {
  const elsewhere = createServer((_req, res) => res.end('other'));
  elsewhere.on('connection', () => { reached += 1; });
  other = await listen(elsewhere);
  const app = createServer((req, res) => {
    const to = new URL(req.url ?? '/', 'http://x').searchParams.get('to');
    if (to) { res.writeHead(302, { location: to }); res.end(); return; }
    res.setHeader('content-type', 'text/html');
    res.end('<title>dev</title>');
  });
  dev = `http://localhost:${await listen(app)}`;
  [guarded, open] = await Promise.all([
    chromium.launch({ args: [...FLAGS, ...devOnlyBrowserArgs(dev, 'admin.example.test')] }), chromium.launch({ args: FLAGS }),
  ]);
});
afterAll(async () => {
  await Promise.all([guarded?.close(), open?.close()]);
  for (const s of servers) { s.closeAllConnections(); s.close(); }
});
beforeEach(() => { reached = 0; });

const hop = (to: string): string => `${dev}/?to=${encodeURIComponent(to)}`;

describe('a browser started with devOnlyBrowserArgs', () => {
  it('opens the dev server, also under the alias and through a redirect on it', async () => {
    const page = await guarded.newPage();
    for (const url of [dev, 'http://admin.example.test/companies', hop('/next')]) {
      await page.goto(url);
      expect(await page.title(), url).toBe('dev');
    }
    await page.close();
  });

  it.each([
    ['a direct visit', (o: number) => `http://localhost:${o}/`], ['another name for this machine', (o: number) => `http://127.0.0.1:${o}/`],
    ['a redirect', (o: number) => hop(`http://localhost:${o}/`)], ['a second redirect', (o: number) => hop(hop(`http://127.0.0.1:${o}/`))],
    ['the alias on another port', (o: number) => `http://admin.example.test:${o}/`],
  ])('never connects to another server: %s', async (_name, url) => {
    const page = await guarded.newPage();
    await expect(page.goto(url(other))).rejects.toThrow(/ERR_NAME_NOT_RESOLVED/);
    expect(reached).toBe(0);
    await page.close();
  });

  it('never connects to another server from a popup, a fetch or a WebSocket, and reports the popup and the redirect hop', async () => {
    const context = await guarded.newContext();
    const asked: string[] = [];
    context.on('request', (r) => asked.push(r.url()));
    const page = await context.newPage();
    await page.goto(dev);
    const failed = context.waitForEvent('requestfailed', (r) => r.isNavigationRequest());
    await page.evaluate((url) => { window.open(url); }, hop(`http://localhost:${other}/popup`));
    await failed;
    await page.evaluate(async (port) => {
      await fetch(`http://localhost:${port}/fetch`, { mode: 'no-cors' }).catch(() => undefined);
      await new Promise((resolve) => { new WebSocket(`ws://127.0.0.1:${port}`).onclose = resolve; });
    }, other);
    expect(asked).toContain(`http://localhost:${other}/popup`);
    expect(reached).toBe(0);
    await context.close();
  });

  it('is needed: a route that aborts the other server lets a redirect through to it', async () => {
    const context = await open.newContext();
    await context.route((url) => url.origin !== dev, (route) => route.abort());
    const page = await context.newPage();
    await page.goto(hop(`http://localhost:${other}/`));
    expect(reached).toBeGreaterThan(0);
    await context.close();
  });
});
