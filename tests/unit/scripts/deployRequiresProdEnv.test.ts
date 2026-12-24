/**
 * A missing production settings file must stop a release. It used to be
 * created from the workspace .env.local, which points at the development
 * database. Behaviour is run on a throwaway folder; the wiring in deploy.sh
 * is pinned by text because running deploy.sh would deploy production.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const helper = join(process.cwd(), 'scripts', 'deploy', 'requireProdEnv.sh');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function run(dir: string, env: NodeJS.ProcessEnv = process.env) {
  return spawnSync('bash', ['-c', `source "${helper}"; require_prod_env_file "$1"; echo REACHED`, 'x', dir], { encoding: 'utf8', env });
}

/** A PATH whose first entry holds a `sudo` that always fails, as when the deploy user has lost sudo. */
function brokenSudoEnv(): NodeJS.ProcessEnv {
  const bin = mkdtempSync(join(tmpdir(), 'deploy-sudo-'));
  dirs.push(bin);
  writeFileSync(join(bin, 'sudo'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` };
}

describe('require_prod_env_file', () => {
  it('stops with a clear message when the production settings file is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-env-'));
    dirs.push(dir);
    const r = run(dir);
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain('REACHED');
    expect(r.stderr).toContain(`${dir}/.env.local is missing`);
    expect(r.stderr).toContain('never copied from the workspace');
  });

  it('stops with "cannot check", not "missing", when sudo itself fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-env-'));
    dirs.push(dir);
    writeFileSync(join(dir, '.env.local'), 'X=1\n', { mode: 0o600 });
    const r = run(dir, brokenSudoEnv());
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain('REACHED');
    expect(r.stderr).toContain(`cannot check ${dir}/.env.local`);
    expect(r.stderr).not.toContain('is missing');
  });

  it('lets the release continue when the file exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-env-'));
    dirs.push(dir);
    writeFileSync(join(dir, '.env.local'), 'X=1\n', { mode: 0o600 });
    const r = run(dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('REACHED');
  });
});

describe('deploy.sh wiring', () => {
  const deploy = readFileSync(join(process.cwd(), 'scripts', 'deploy.sh'), 'utf8');
  const lines = deploy.split('\n');
  const idx = (re: RegExp): number => lines.findIndex((l) => !l.trim().startsWith('#') && re.test(l));

  it('checks the production file right after taking the deploy lock, before anything reads or builds', () => {
    const check = idx(/^require_prod_env_file "\$DEPLOY_DIR"$/);
    const lock = idx(/flock -n 9/);
    expect(check).toBeGreaterThan(lock);
    expect(check).toBeLessThan(idx(/^export GIT_SHA=/));
    expect(check).toBeLessThan(idx(/check-migration-parity\.ts/));
  });

  it('never installs the workspace .env.local as the production file', () => {
    expect(deploy).not.toMatch(/install[^\n]*"\$ENV_LOCAL"[^\n]*"\$DEPLOY_DIR\/\.env\.local"/);
    expect(deploy).not.toMatch(/cp[^\n]*"\$ENV_LOCAL"[^\n]*"\$DEPLOY_DIR/);
  });
});
