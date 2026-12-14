import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const nextConfig = require('../../../next.config.js') as {
  images?: { unoptimized?: boolean };
};

describe('Next image security stop-gap', () => {
  it('disables the vulnerable Next 14 image optimizer', () => {
    expect(nextConfig.images?.unoptimized).toBe(true);
  });
});

type Redirect = { source: string; destination: string; permanent: boolean };
const withRedirects = nextConfig as unknown as { redirects: () => Promise<Redirect[]> };

describe('Bank Feeds folded into Statement Imports', () => {
  it('redirects /accounting/bank-feeds and its sub-paths to Statement Imports, permanently', async () => {
    const redirects = await withRedirects.redirects();
    for (const source of ['/accounting/bank-feeds', '/accounting/bank-feeds/:path*']) {
      const r = redirects.find((x) => x.source === source);
      expect(r, source).toEqual({ source, destination: '/accounting/bank/statements', permanent: true });
    }
  });

  it('never redirects an API route', async () => {
    const redirects = await withRedirects.redirects();
    for (const r of redirects) expect(r.source.startsWith('/api/'), r.source).toBe(false);
  });
});

describe('One dashboard is home', () => {
  it('redirects /home to /accounting, temporarily', async () => {
    const redirects = await withRedirects.redirects();
    expect(redirects.filter((x) => x.source === '/home')).toEqual([
      { source: '/home', destination: '/accounting', permanent: false },
    ]);
  });
});

describe('Supplier purchase orders retired into purchase orders (migration 1022)', () => {
  it('redirects the legacy list and detail pages to the canonical ones; a copy keeps its id', async () => {
    const redirects = await withRedirects.redirects();
    expect(redirects.filter((x) => x.source.startsWith('/accounting/supplier-purchase-orders'))).toEqual([
      { source: '/accounting/supplier-purchase-orders', destination: '/accounting/purchase-orders', permanent: false },
      { source: '/accounting/supplier-purchase-orders/:poId', destination: '/accounting/purchase-orders/:poId', permanent: false },
    ]);
  });
});

describe('Payroll year-end workflow retired (W31)', () => {
  it('redirects /payroll/year-end to /accounting/year-end with a 307 (permanent: false), and no page or status API sits behind it', async () => {
    const redirects = await withRedirects.redirects();
    expect(redirects.filter((x) => x.source === '/payroll/year-end')).toEqual([
      { source: '/payroll/year-end', destination: '/accounting/year-end', permanent: false },
    ]);
    const root = join(__dirname, '../../..');
    expect(existsSync(join(root, 'pages/payroll/year-end'))).toBe(false);
    expect(existsSync(join(root, 'pages/api/payroll/year-end'))).toBe(false);
  });
});

describe('the /auth/v1 proxy origin', () => {
  const dest = async (): Promise<string> => {
    const rules = await (nextConfig as unknown as { rewrites: () => Promise<{ source: string; destination: string }[]> }).rewrites();
    return rules.find((r) => r.source === '/auth/v1/:path*')!.destination;
  };
  afterEach(() => { vi.unstubAllEnvs(); });

  it('follows GOTRUE_PROXY_ORIGIN in dev', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('GOTRUE_PROXY_ORIGIN', 'http://dev-gotrue.test:7791');
    expect(await dest()).toBe('http://dev-gotrue.test:7791/auth/v1/:path*');
  });
  it('defaults to GOTRUE_URL without its path in dev, so an unset origin does not fall back to production\'s GoTrue', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('GOTRUE_PROXY_ORIGIN', '');
    vi.stubEnv('GOTRUE_URL', 'http://dev-gotrue.test:7791/auth/v1');
    expect(await dest()).toBe('http://dev-gotrue.test:7791/auth/v1/:path*');
  });
  it.each(['http://dev-gotrue.test:7791/', 'http://dev-gotrue.test:7791/auth/v1/', 'http://dev-gotrue.test:7791/auth/v1'])('normalises %s to an origin', async (v) => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('GOTRUE_PROXY_ORIGIN', v);
    expect(await dest()).toBe('http://dev-gotrue.test:7791/auth/v1/:path*');
  });
  it('is ignored by a production build, so a dev .env.local in the build tree cannot redirect it', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('GOTRUE_PROXY_ORIGIN', 'http://dev-gotrue.test:7791');
    expect(await dest()).toBe('http://localhost:7770/auth/v1/:path*');
  });
});
