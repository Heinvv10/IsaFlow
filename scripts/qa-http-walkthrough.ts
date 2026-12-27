/**
 * Cycle 2: HTTP-level walkthrough against a running IsaFlow dev server.
 *
 * Verifies the audit's UI-layer claims by calling the same API endpoints the
 * UI calls, with real auth cookies. If a query returns empty over HTTP when
 * cycle-1 (DB-direct) showed it had data, the bug is in the API/auth/RLS
 * layer. If both pass, the bug is in the React UI.
 *
 * It signs in and posts writes (a customer payment among them), so it runs against dev only. Before the login it
 * refuses every address except http://localhost|127.0.0.1:<3200-3799>, and a server there that does not report a dev or
 * CI database (tests/e2e/helpers/devTarget.ts). Production is refused and there is no override.
 *
 * It takes no arguments; the target comes from the environment only.
 *
 * Optional env:
 *   QA_BASE_URL              — default http://localhost:3200
 * Required env (no default for password — fail loudly if missing):
 *   QA_ADMIN_EMAIL
 *   QA_ADMIN_PASSWORD
 *   COMPANY_ID_ISADEMO2      — set by provision-isademo2.ts
 */

import { loadDotenvLocal, getIsaDemo2CompanyId } from './_qa';
import { HttpClient, authAndSwitchCompany } from './qa-http/client';
import { HttpFindings } from './qa-http/types';
import {
  journeyWorkItems, journeyPracticeUsers,
  journeyPaymentValidation, journeyApprovalsFilter,
} from './qa-http/journeys';
import { writeHttpReports } from './qa-http/report';
import { assertDevOrCiOrigin, assertDevServer, DEFAULT_DEV_BASE_URL } from '../tests/e2e/helpers/devTarget';

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`ERROR: ${name} is required. Set it in .env.local or pass on the command line.`);
    process.exit(1);
  }
  return v;
}

/** The origin (no trailing slash) of the dev server to walk through. Throws for anything else; an empty value is not "unset". */
export function walkthroughBaseUrl(env: Record<string, string | undefined> = process.env): string {
  return assertDevOrCiOrigin(env.QA_BASE_URL ?? DEFAULT_DEV_BASE_URL, 'QA_BASE_URL');
}

export async function main(): Promise<void> {
  if (process.argv.length > 2) throw new Error('qa-http-walkthrough takes no arguments; name the dev server in QA_BASE_URL');
  walkthroughBaseUrl(); // Before .env.local: loadDotenvLocal replaces an empty QA_BASE_URL with the file's value.
  loadDotenvLocal();
  const BASE_URL = walkthroughBaseUrl();
  const EMAIL    = requireEnv('QA_ADMIN_EMAIL');
  const PASSWORD = requireEnv('QA_ADMIN_PASSWORD');
  const COMPANY_ID = getIsaDemo2CompanyId();
  await assertDevServer(BASE_URL);

  console.log('Cycle 2 HTTP walkthrough — IsaDemo2');
  const client = new HttpClient(BASE_URL);
  const fc = new HttpFindings();

  await authAndSwitchCompany(client, EMAIL, PASSWORD, COMPANY_ID);

  await journeyWorkItems(client, fc);
  await journeyPracticeUsers(client, fc);
  await journeyPaymentValidation(client, fc);
  await journeyApprovalsFilter(client, fc);

  const sum = fc.summary();
  console.log(`\nTotal: ${fc.all().length} | PASS=${sum.pass} FAIL=${sum.fail} INFO=${sum.info} BLOCKED=${sum.blocked}`);
  const { json, md } = writeHttpReports(fc.all(), sum, BASE_URL, COMPANY_ID);
  console.log(`\nReports:\n  ${json}\n  ${md}`);
}

if (process.argv[1]?.endsWith('qa-http-walkthrough.ts')) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
