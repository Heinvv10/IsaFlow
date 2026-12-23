/**
 * Migration 1069 (#1661: supplier bank verification on by default): the file's shape. Text only; the SQL runs in
 * tests/integration/supplier-bank-default-on.migration.int.test.ts. These pins keep what the review depends on:
 * create_company_with_owner is 1058 plus one line, the default-on function only switches ON for a new company, the
 * backfill re-enables the 876 guard it switches off, and it baselines only companies never switched on before.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = path.join(process.cwd(), 'scripts/migrations/sql');
const MIGRATION = readFileSync(path.join(dir, '1069_supplier_bank_verification_default_on.sql'), 'utf8');
const M1058 = readFileSync(path.join(dir, '1058_mcp_connector_default_on_self_serve.sql'), 'utf8');

function body(src: string, fn: string): string {
  const start = src.indexOf(`CREATE OR REPLACE FUNCTION public.${fn}(`);
  expect(start, fn).toBeGreaterThan(-1);
  const end = src.indexOf('\n$$;', start);
  expect(end, fn).toBeGreaterThan(start);
  return src.slice(start, end);
}
const stripComments = (s: string): string =>
  s.split('\n').map((l) => l.replace(/--.*$/, '').trimEnd()).filter((l) => l.trim() !== '').join('\n');

const PERFORM_LINE = 'PERFORM public.supplier_bank_verification_default_on(new_row.id, caller_id);';

describe('1069: create_company_with_owner', () => {
  it('is the 1058 body verbatim plus the one default-on PERFORM, after the owner membership', () => {
    const now = stripComments(body(MIGRATION, 'create_company_with_owner'));
    const before = stripComments(body(M1058, 'create_company_with_owner'));
    expect(now).toContain(PERFORM_LINE);
    expect(now.split('\n').filter((l) => l.trim() !== PERFORM_LINE).join('\n')).toBe(before);
    const b = body(MIGRATION, 'create_company_with_owner');
    expect(b.indexOf(PERFORM_LINE)).toBeGreaterThan(b.indexOf('INSERT INTO public.company_users'));
  });

  it('is re-registered in app_definer_reviews, with the new definer', () => {
    expect(MIGRATION).toMatch(/\('create_company_with_owner\(jsonb\)', 'public\.create_company_with_owner\(jsonb\)'/);
    expect(MIGRATION).toMatch(/\('supplier_bank_verification_default_on\(uuid,text\)', 'public\.supplier_bank_verification_default_on\(uuid, text\)'/);
    expect(MIGRATION).toContain('ON CONFLICT (signature) DO UPDATE SET writes = EXCLUDED.writes, body_md5 = EXCLUDED.body_md5');
  });
});

describe('1069: supplier_bank_verification_default_on', () => {
  const b = body(MIGRATION, 'supplier_bank_verification_default_on');

  it('is a SECURITY DEFINER with a pinned search_path, never granted to app_user', () => {
    expect(b).toMatch(/SECURITY DEFINER/);
    expect(b).toContain('SET search_path = pg_catalog, public, pg_temp');
    expect(MIGRATION).not.toMatch(/GRANT EXECUTE ON FUNCTION public\.supplier_bank_verification_default_on\(uuid, text\) TO [^;]*app_user/);
    expect(MIGRATION).toContain('REVOKE ALL ON FUNCTION public.supplier_bank_verification_default_on(uuid, text) FROM app_user;');
  });

  it('only switches supplier_bank_details ON, for a new company, never overwriting, writing no verification', () => {
    expect(b).toContain("VALUES (p_company, 'supplier_bank_details', p_actor)");
    expect(b).toContain('DO NOTHING');
    expect(b).not.toMatch(/DO UPDATE|DELETE|UPDATE public|supplier_bank_verifications/);
    expect(b).toMatch(/c\.created_at >= pg_catalog\.now\(\) - interval '10 minutes'/);
  });
});

describe('1069: the backfill', () => {
  const start = MIGRATION.indexOf('DISABLE TRIGGER supplier_bank_verification_guard');
  const end = MIGRATION.indexOf('ENABLE TRIGGER supplier_bank_verification_guard');

  it('turns the 876 guard back on in the same block, and halts if it is not on', () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(MIGRATION.slice(start, end)).not.toContain('END $$;');
    expect(MIGRATION.indexOf("t.tgname = 'supplier_bank_verification_guard' AND t.tgenabled <> 'O'")).toBeGreaterThan(end);
  });

  it('baselines only companies never switched on before, only suppliers not deleted that have bank details', () => {
    const loop = MIGRATION.slice(start, end);
    expect(loop).toContain('IF NOT c.on_before THEN');
    expect(loop).toContain('s.deleted_at IS NULL');
    expect(loop).toContain('public.supplier_bank_details_present(');
    expect(loop).toMatch(/WHERE NOT EXISTS \(SELECT 1 FROM public\.approval_enforcement ae/);
  });
});
