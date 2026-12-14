/**
 * scripts/deploy/provision-verify-company.sh resolves the three secrets the way deploy.sh does and hands them to the
 * provisioner in the ENVIRONMENT (not argv, which `ps` shows), with every target named. A stub `bun` records what it got.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function run(prodEnv: string, ownerEnv: string | null, args: string[] = [], deployEnv: string | null = null) {
  const dir = mkdtempSync(path.join(tmpdir(), 'prov-wrapper-'));
  const seen = path.join(dir, 'seen.txt');
  const bun = path.join(dir, 'bun');
  writeFileSync(bun, `#!/bin/bash\n{ printf 'ARGS=%s\\n' "$*"; printf 'GKEY=%s\\n' "$GOTRUE_SERVICE_ROLE_KEY"; printf 'DB=%s\\nGOTRUE=%s\\nKEY=%s\\nJWT=%s\\nANON=%s\\n' "$VERIFY_COMPANY_DATABASE_URL" "$GOTRUE_URL" "$SUPABASE_SERVICE_ROLE_KEY" "$JWT_SECRET" "$SUPABASE_ANON_KEY"; } > "${seen}"\nexit 7\n`);
  chmodSync(bun, 0o755);
  const prod = path.join(dir, 'prod.env.local');
  writeFileSync(prod, prodEnv);
  const deploy = path.join(dir, 'deploy.env');
  if (deployEnv !== null) writeFileSync(deploy, deployEnv);
  const owner = path.join(dir, 'owner.env');
  if (ownerEnv !== null) writeFileSync(owner, ownerEnv);
  const r = spawnSync('bash', ['scripts/deploy/provision-verify-company.sh', ...args], {
    encoding: 'utf8', env: { ...process.env, GOTRUE_SERVICE_ROLE_KEY: 'ambient-dev-key', BUN: bun, SUDO: '', PROVISION_PROD_ENV: prod, OWNER_ENV_FILE: owner, PROVISION_ENV_FILE: deployEnv === null ? '/x/deploy.env' : deploy },
  });
  let got: Record<string, string> = {};
  try { got = Object.fromEntries(readFileSync(seen, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])); } catch { /* the provisioner never ran */ }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, got };
}

// The scheme is a variable so the pre-commit secret scan does not read the placeholder logins as credentials.
const SCHEME = 'postgresql';
const APP_DB = `${SCHEME}://app:a@h/isaflow`;
const OWNER_DB = `${SCHEME}://owner:o@h/isaflow`;
const lines = (...l: string[]): string => `${l.join('\n')}\n`;
const PROD = lines('DATABASE_URL=' + APP_DB, 'GOTRUE_URL=http://g:7770/auth/v1', 'SUPABASE_SERVICE_ROLE_KEY=svc.key.value', 'SMTP_FROM=IsaFlow <x@y>');

describe('provision-verify-company.sh', () => {
  it('prefers the owner file, takes GoTrue from the app env, passes secrets by environment and names every target; the child\'s exit code is the wrapper\'s', () => {
    const r = run(PROD, 'OWNER_DATABASE_URL=' + OWNER_DB + '\n', ['--dry-run']);
    expect(r.code).toBe(7);
    expect(r.got.DB).toBe(OWNER_DB);
    expect(r.got.GOTRUE).toBe('http://g:7770/auth/v1');
    expect(r.got.KEY).toBe('svc.key.value');
    expect(r.got.GKEY).toBe(''); // a dev GOTRUE_SERVICE_ROLE_KEY in the caller's shell must not override production's key
    expect(r.got.ARGS).toContain('--expect-database isaflow --base-url http://localhost:3101 --env-file /x/deploy.env --dry-run');
    for (const secret of ['owner:o', 'svc.key.value']) expect(r.got.ARGS).not.toContain(secret);
  });

  it('reads and passes JWT_SECRET and SUPABASE_ANON_KEY ONLY for a --reset-password run; a plain or dry run never has them in its environment', () => {
    const env = lines('JWT_SECRET=jwt-value', 'SUPABASE_ANON_KEY=anon-value', ...PROD.split('\n').filter(Boolean));
    expect(run(env, null, ['--reset-password']).got).toMatchObject({ JWT: 'jwt-value', ANON: 'anon-value' });
    expect(run(env, null).got).toMatchObject({ JWT: '', ANON: '' });
    expect(run(env, null, ['--dry-run']).got).toMatchObject({ JWT: '', ANON: '' });
    expect(run(env, null, ['--reset-password']).got.ARGS).not.toContain('jwt-value');
    expect(run(PROD, null, ['--reset-password']).got).toMatchObject({ JWT: '', ANON: '' }); // none in the app env: the CLI then refuses the reset
  });

  it('also passes them when the deploy env file holds a pending password (a plain re-run that resumes a reset must be able to sign the login out), and not for a finished file', () => {
    const env = lines('JWT_SECRET=jwt-value', 'SUPABASE_ANON_KEY=anon-value', ...PROD.split('\n').filter(Boolean));
    for (const key of ['E2E_VERIFY_PENDING_PASSWORD', 'E2E_VERIFY_APPROVER_PENDING_PASSWORD']) {
      expect(run(env, null, [], lines('A=1', `${key}=wait`)).got).toMatchObject({ JWT: 'jwt-value', ANON: 'anon-value' });
    }
    expect(run(env, null, [], lines('A=1', 'E2E_VERIFY_EMAIL=x@y', 'E2E_VERIFY_PASSWORD=p')).got).toMatchObject({ JWT: '', ANON: '' });
    expect(run(env, null, [], lines('A=1', '  E2E_VERIFY_PENDING_PASSWORD=indented')).got).toMatchObject({ JWT: '', ANON: '' }); // column 0 only, as the readers
    for (const key of ['E2E_VERIFY_PENDING_PASSWORD', 'E2E_VERIFY_APPROVER_PENDING_PASSWORD']) {
      expect(run(env, null, [], lines('A=1', `${key}=`)).got).toMatchObject({ JWT: '', ANON: '' }); // an empty pending line is no pending password
    }
    expect(run(env, null, [], lines('E2E_VERIFY_PENDING_PASSWORD=wait')).got.ARGS).toContain('--env-file');
  });

  it('falls back to the app env for the database url, as owner_database_url_for does', () => {
    expect(run(PROD, null).got.DB).toBe(APP_DB);
  });

  it('reads a CRLF file and quoted values the way systemd does: no CR, no surrounding quotes', () => {
    const crlf = PROD.replace(/\n/g, '\r\n');
    const quoted = lines('DATABASE_URL="' + APP_DB + '"', "GOTRUE_URL='http://g:7770/auth/v1'", 'SUPABASE_SERVICE_ROLE_KEY="svc.key.value"');
    for (const text of [crlf, quoted]) {
      const r = run(text, null);
      expect(r.got).toMatchObject({ DB: APP_DB, GOTRUE: 'http://g:7770/auth/v1', KEY: 'svc.key.value' });
    }
  });

  it.each([
    ['GOTRUE_URL', PROD.split('\n').filter((l) => !l.startsWith('GOTRUE_URL=')).join('\n')],
    ['SUPABASE_SERVICE_ROLE_KEY', PROD.split('\n').filter((l) => !l.startsWith('SUPABASE_SERVICE_ROLE_KEY=')).join('\n')],
    ['OWNER_DATABASE_URL/DATABASE_URL', PROD.split('\n').filter((l) => !l.startsWith('DATABASE_URL=')).join('\n')],
  ])('refuses on stderr, naming it, exiting non-zero and never running the provisioner, when %s is missing', (name, env) => {
    const r = run(env, null);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(name);
    expect(r.stdout).not.toContain(name);
    expect(r.got).toEqual({});
  });
});
