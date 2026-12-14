/** @type {import('next').NextConfig} */

// Security headers + CSP live in a CJS module so the policy is unit-testable
// (tests/unit/config/securityHeaders.test.ts). See that module for the WS-5
// pentest rationale (M2 wildcard tightening, L3 X-XSS-Protection, M1/M10 notes).
const { securityHeaders } = require('./config/securityHeaders');

const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  compress: true,
  output: 'standalone',
  productionBrowserSourceMaps: process.env.SENTRY_ENABLED === 'true',

  // Pin the file-tracing root to THIS project dir so the standalone build emits
  // a flat layout (server.js at .next/standalone/) that scripts/deploy.sh expects.
  // Without this, Next auto-detects the parent workspace dir (which contains a
  // package.json) as the root and nests output under .next/standalone/IsaFlow/,
  // breaking the deploy rsync. This option is top-level in Next 15.
  outputFileTracingRoot: __dirname,
  // Sharp and runtime-loaded assets are not all found by static tracing.
  outputFileTracingIncludes: {
    '/**/*': [
      './node_modules/sharp/**/*',
      './node_modules/@img/**/*',
      // pdf-parse is loaded via runtime require() inside a try/catch
      // (src/modules/accounting/utils/bankPdfParser.ts), so the
      // standalone-build static tracer doesn't pick it up. Force-include
      // the package and its native pdfjs-dist + canvas dependencies so
      // bank statement PDF imports work in production.
      './node_modules/pdf-parse/**/*',
      './node_modules/pdfjs-dist/**/*',
      './node_modules/@napi-rs/canvas/**/*',
      './node_modules/@napi-rs/canvas-*/**/*',
      // Blog pages, the RSS feed and the sitemap read content/blog/** with fs at
      // ISR/request time; the static tracer cannot see those reads.
      './content/blog/**/*',
      // The server-rendered sitemap reads help content on each request.
      './content/help/**/*',
    ],
  },

  eslint: {
    ignoreDuringBuilds: true,
  },

  // Blog hero/screenshot images are served as WebP (Next's default, pinned here).
  images: {
    // Stop-gap for GHSA-2464-fhr4-w9xw / GHSA-2xp9-vwfh-vxw4 until Next 15.
    unoptimized: true,
    formats: ['image/webp'],
  },

  experimental: {
    optimizePackageImports: ['lucide-react', 'recharts'],
  },

  // Proxy GoTrue's /auth/v1/* through the app. GoTrue recovery emails link
  // to {SITE_URL}/auth/v1/verify?... and the Cloudflare tunnel for
  // app.isaflow.co.za goes direct to Next.js (bypasses nginx), so the proxy
  // has to live here.
  async rewrites() {
    return [
      {
        source: '/auth/v1/:path*',
        // Dev only: a production build ignores GOTRUE_PROXY_ORIGIN / GOTRUE_URL here, so a dev .env.local in the build tree cannot
        // redirect it. In dev the origin is GOTRUE_PROXY_ORIGIN, else GOTRUE_URL without its /auth/v1 path, else the shared stack.
        destination: `${(process.env.NODE_ENV !== 'production' && (process.env.GOTRUE_PROXY_ORIGIN || process.env.GOTRUE_URL || '').replace(/\/auth\/v1\/?$/, '').replace(/\/+$/, '')) || 'http://localhost:7770'}/auth/v1/:path*`,
      },
      // OAuth discovery (RFC 8414 / 9728) for the MCP connector — clients
      // resolve these before starting the browser OAuth flow.
      { source: '/.well-known/oauth-authorization-server', destination: '/api/oauth/metadata' },
      { source: '/.well-known/oauth-protected-resource', destination: '/api/oauth/resource-metadata' },
      { source: '/.well-known/oauth-protected-resource/api/mcp', destination: '/api/oauth/resource-metadata' },
    ];
  },

  // Backward-compatibility redirects for deleted shim pages
  async redirects() {
    return [
      { source: '/accounting/audit-trail', destination: '/accounting/reports/audit-trail', permanent: true },
      { source: '/accounting/bank-rules', destination: '/accounting/bank-reconciliation/rules', permanent: true },
      { source: '/accounting/data-import', destination: '/accounting/sage-migration', permanent: true },
      { source: '/accounting/vat-return', destination: '/accounting/sars/vat201', permanent: true },
      // One VAT201 surface: the old report page is retired, its query string carries over.
      { source: '/accounting/reports/vat-return', destination: '/accounting/sars/vat201', permanent: false },
      { source: '/accounting/reports/customer', destination: '/accounting/reports/customer-reports', permanent: true },
      { source: '/accounting/reports/supplier', destination: '/accounting/reports/supplier-reports', permanent: true },
      { source: '/accounting/reports/trial-balance', destination: '/accounting/trial-balance', permanent: true },
      { source: '/accounting/balance-sheet', destination: '/accounting/reports/balance-sheet', permanent: true },
      // bank-statements: 308 (permanent). The destination URL has been stable
      // since the page first shipped under /accounting/bank/statements. The
      // legacy short path /accounting/bank-statements is the rename source —
      // we own both, and there is no plan to relocate the destination again.
      // 308 lets browsers and CDN edges cache the redirect; if the destination
      // ever moves, we'd need to retire this redirect via a deploy that
      // explicitly invalidates the cached redirect.
      { source: '/accounting/bank-statements', destination: '/accounting/bank/statements', permanent: true },
      { source: '/accounting/bank-statements/:path*', destination: '/accounting/bank/statements/:path*', permanent: true },
      // Bank Feeds was folded into Statement Imports (audit b.5, 2026-11-11):
      // IsaFlow imports statements the user uploads and has no live bank feed.
      // Page paths only; /api/accounting/bank-feeds/* is not matched.
      { source: '/accounting/bank-feeds', destination: '/accounting/bank/statements', permanent: true },
      { source: '/accounting/bank-feeds/:path*', destination: '/accounting/bank/statements', permanent: true },
      { source: '/accounting/income-statement', destination: '/accounting/reports/income-statement', permanent: true },
      { source: '/accounting/quotes', destination: '/accounting/customer-quotes', permanent: false },
      { source: '/accounting/sales-orders', destination: '/accounting/customer-sales-orders', permanent: false },
      // Supplier purchase orders retired into purchase orders (migration 1022): each copy keeps its id.
      { source: '/accounting/supplier-purchase-orders', destination: '/accounting/purchase-orders', permanent: false },
      { source: '/accounting/supplier-purchase-orders/:poId', destination: '/accounting/purchase-orders/:poId', permanent: false },
      { source: '/accounting/sars/vat-adjustments', destination: '/accounting/vat-adjustments', permanent: true },
      // The budget workspace's preview URL (budgets P2 PR-C) became the budgets page itself (PR-D).
      { source: '/accounting/budgets/workspace', destination: '/accounting/budgets', permanent: true },
      // Nav menu roots — ensure clicking a top-level menu label never 404s
      { source: '/accounting/banking', destination: '/accounting/bank-accounts', permanent: false },
      { source: '/accounting/vat', destination: '/accounting/sars/vat201', permanent: false },
      // One dashboard is home (app audit P2.5 item 5, 2026-11-12): /home was a second
      // dashboard. Temporary, so a revert needs no cache flush; the query string carries over.
      { source: '/home', destination: '/accounting', permanent: false },
      { source: '/payroll', destination: '/payroll/employees', permanent: false },
      { source: '/payroll/dashboard', destination: '/payroll/employees', permanent: false },
      { source: '/payroll/year-end', destination: '/accounting/year-end', permanent: false },
    ];
  },

  // Security headers (see config/securityHeaders.js)
  async headers() {
    return [
      {
        source: '/:path*',
        headers: securityHeaders(process.env.NODE_ENV),
      },
      // River hero and South Africa band media (public/landing/river, public/landing/sa): a week in
      // the browser. Without this Next serves public files with max-age=0. Rename a file to replace it.
      {
        source: '/landing/:dir(river|sa)/:file*',
        headers: [{ key: 'Cache-Control', value: 'public, max-age=604800' }],
      },
    ];
  },

  // Webpack config
  webpack: (config, { isServer, dev }) => {
    // Prevent corrupted on-disk chunk cache that causes "Cannot find module" errors.
    // Using memory cache in all modes avoids stale pack files between builds.
    config.cache = { type: 'memory' };
    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        net: false,
        tls: false,
        crypto: false,
        async_hooks: false,
      };
    } else {
      // pdf-parse uses dynamic ESM imports of pdfjs-dist (ships its own
      // worker via import()), which webpack can't bundle correctly —
      // the resulting chunk throws at runtime. Mark these as externals
      // so the server build emits a real `require()` that resolves
      // from node_modules at run time.
      config.externals = config.externals || [];
      const list = Array.isArray(config.externals) ? config.externals : [config.externals];
      list.push('pdf-parse', 'pdfjs-dist', '@napi-rs/canvas');
      config.externals = list;
    }
    return config;
  },
};

const { withSentryConfig } = require('@sentry/nextjs/config');

module.exports = withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,
  url: process.env.SENTRY_URL,
  silent: !process.env.CI,
  // Pin the release name to GIT_SHA so the webpack plugin creates
  // exactly the release that scripts/deploy.sh later finalises via
  // `sentry-cli releases finalize "$GIT_SHA"`.
  release: process.env.SENTRY_RELEASE
    ? { name: process.env.SENTRY_RELEASE }
    : undefined,
  // Source maps go up only from a production deploy: scripts/deploy.sh exports SENTRY_UPLOAD_SOURCEMAPS=true. CI, worktree and dev
  // builds that happen to see a SENTRY_AUTH_TOKEN (e.g. via .env.local) no longer upload.
  sourcemaps: {
    disable: process.env.SENTRY_UPLOAD_SOURCEMAPS !== 'true' || !process.env.SENTRY_AUTH_TOKEN,
  },
  hideSourceMaps: true,
  webpack: {
    treeshake: {
      removeDebugLogging: true,
    },
  },
});
