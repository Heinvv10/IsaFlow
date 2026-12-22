import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  // tsconfig sets `jsx: "preserve"` for Next.js, which leaves JSX in the
  // output and makes Vite refuse any .tsx a test imports (see
  // vitest.config.ts). Needed here too now that an integration test renders
  // a component (IncomeStatementBlock) to prove the grid foots.
  plugins: [react()],
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/integration/**/*.test.ts'],
    testTimeout: 30000,
    // Files share one database: in parallel they deadlock, and one file's leftover-role sweep (headerWriterRole.ts)
    // could drop a role another is using. The gate also passes --no-file-parallelism; this covers a plain run.
    fileParallelism: false,
    // In the gate only: fails the suite that leaves a deploy integrity check failing (deployChecksGuard.ts), or a
    // trigger in another mode than it found it (triggerModeGuard.ts).
    setupFiles: ['tests/integration/helpers/deployChecksGuard.ts', 'tests/integration/helpers/triggerModeGuard.ts'],
    env: {
      // Fallback DATABASE_URL so tests that don't use the DB can import
      // neon-dependent modules without a real connection string.
      // Tests that need real DB access must have DATABASE_URL in the environment.
      DATABASE_URL: process.env.DATABASE_URL ?? 'postgresql://dummy:dummy@dummy.neon.tech/test',
      // A dev shell's GoTrue admin key must not override the key these suites mint for their disposable GoTrue.
      GOTRUE_SERVICE_ROLE_KEY: '',
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
});
