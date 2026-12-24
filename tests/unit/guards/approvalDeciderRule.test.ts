/**
 * Who may approve is one rule (idMayDecide in gl/approvalRank.ts; approval_id_may_decide in migration 1065).
 * Every file under src/ or pages/ that lists the company's other members, ranks a member's own stored role for a bank
 * control, or decides, asks it, or is named here with the reason it need not. So does every caller of a helper that
 * answers from those facts (HELPERS below, derived: an exported function that reads them, or that asks the rule), since
 * a helper that filters the OTHER approvers says nothing about the one acting. The SQL half is
 * tests/integration/w7-aab-decider-rule-schema.int.test.ts.
 *
 * When this fails on your change: filter the members you count with idMayDecide, and refuse the acting user an approval
 * with ID_MAY_NOT_DECIDE before any other check.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const FACTS = 'approval_company_other_members\\(|ownCompanyRole\\(|actorRank\\(|approval_request_decide\\(';
const NEED_NOT: Record<string, string> = {
  'src/modules/accounting/services/ap/supplierBankBaseline.ts': 'defines ownCompanyRole; its callers judge',
  'src/modules/accounting/services/bank/autoPostSettingsService.ts': 'who may loosen a setting, not an approval of a document',
  'src/modules/accounting/services/budgets/overspendAlerts.ts': 'who is notified',
  'src/modules/accounting/services/budgets/sliceReviewRead.ts': 'who is notified',
  'src/modules/accounting/services/comments/recordCommentService.ts': 'who can be mentioned',
  'src/modules/accounting/services/gl/approvalRequestWrites.ts': 'calls approval_request_decide after assertMayDecide; the function applies the rule itself',
  'src/modules/accounting/services/gl/approvalRuleGuards.ts': 'who may change a rule, not an approval of a document',
};
/**
 * Every exported function that reads those facts or asks the rule (derived by helpersOf; a new one turns this red until
 * it is placed here). JUDGES refuse the acting user themselves, or answer about a company with nobody acting: a caller
 * needs nothing more. COUNTS answer only about the OTHER members or the authors: every caller must ask idMayDecide.
 * APART approve nothing.
 */
const S = 'src/modules/accounting/services';
const JUDGES = [
  `${S}/ap/supplierBankVerifiers.ts#assertMayVerify`, `${S}/ap/supplierBankVerifiers.ts#verifierView`,
  `${S}/bank/bankControlRefusal.ts#isSoleAtFloor`, `${S}/bank/bankRuleApprovers.ts#assertMayDecide`,
  `${S}/bank/bankRuleApprovers.ts#decideHint`, `${S}/core/payRunApproverGuard.ts#assertPayRunApproverRetained`,
  `${S}/core/payRunApproverGuard.ts#assertPayRunApproverRetainedEverywhere`,
  `${S}/core/payRunApproverGuard.ts#findStrandedPayRunRequests`, `${S}/core/payRunApproverGuard.ts#refuseLastPayRunApprover`,
  `${S}/gl/approvalAuthority.ts#assertMayDecide`, `${S}/gl/approvalEnforcement.ts#enableEnforcement`,
  `${S}/gl/approvalGateExempt.ts#assertMayImportOpenBills`, `${S}/gl/approvalGateExempt.ts#withApprovalGateExempt`,
  `${S}/payroll/taxDirectiveApprover.ts#judgeDirectiveApprover`, `${S}/payroll/taxDirectiveLeaverUndo.ts#judgeLeaverExitUndo`,
];
const COUNTS = [
  `${S}/bank/bankControlRefusal.ts#otherActiveMembers`, `${S}/bank/bankRuleApprovers.ts#approverFacts`,
  `${S}/gl/approvalAuthors.ts#contentAuthorRefusal`, `${S}/gl/approvalSelfApproval.ts#soleApproverFacts`,
  `${S}/payroll/taxDirectiveApprover.ts#anotherApproverBlocks`,
];
const APART: Record<string, string> = {
  [`${S}/bank/autoPostSettingsService.ts#updateAutoPostSettings`]: 'a setting',
  [`${S}/budgets/overspendAlerts.ts#evaluateOverspend`]: 'who is notified',
  [`${S}/budgets/sliceReviewRead.ts#sliceReviewers`]: 'who is notified',
  [`${S}/comments/recordCommentService.ts#listComments`]: 'who can be mentioned',
  [`${S}/gl/approvalAuthors.ts#timeEntryAuthor`]: 'whom a list of authors names',
  [`${S}/gl/approvalRank.ts#demandableApproverRoles`]: 'the roles a rule may name',
  [`${S}/gl/approvalRank.ts#mayDemandRole`]: 'the roles a rule may name',
  [`${S}/gl/approvalRequestWrites.ts#decideRequestRow`]: 'the SQL function it calls applies the rule',
  [`${S}/gl/approvalRuleGuards.ts#assertMayEditRule`]: 'a rule',
  [`${S}/gl/approvalRuleGuards.ts#mayWeakenAtLevel`]: 'a rule',
  [`${S}/payroll/taxDirectiveApprover.ts#approversAtCreate`]: 'records who could approve at capture',
};
const grep = (pattern: string, ...paths: string[]) =>
  execFileSync('git', ['grep', '-lE', '--untracked', pattern, '--', ...paths], { encoding: 'utf8' }).trim().split('\n');
const SOURCES = ['src/*.ts', 'src/*.tsx', 'pages/*.ts', 'pages/*.tsx'];
/** The file without comments and import lines, so naming the rule is not using it. */
const code = (file: string) => readFileSync(file, 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/^import [\s\S]*?;$/gm, '');
const asks = (file: string) => /\bidMayDecide\b/.test(code(file));

/** A file's top-level functions: name, whether exported, body. */
const functionsOf = (file: string) => code(file).split(/^(?=(?:export )?(?:async )?(?:function|const) )/m).flatMap((chunk) => {
  const m = /^(export )?(?:async )?(?:function|const) (\w+)/.exec(chunk);
  return m && /\(/.test(chunk) ? [{ name: m[2]!, exported: Boolean(m[1]), body: chunk.slice(m[0].length) }] : [];
});
/** Exported functions of `file` that read the facts, or ask the rule, themselves or through a function beside them. */
function helpersOf(file: string): string[] {
  const all = functionsOf(file);
  const found = new Set(all.filter((f) => new RegExp(`${FACTS}|\\bidMayDecide\\(`).test(f.body)).map((f) => f.name));
  for (let size = -1; size !== found.size;) {
    size = found.size;
    for (const f of all) if ([...found].some((name) => new RegExp(`\\b${name}\\(`).test(f.body))) found.add(f.name);
  }
  return all.filter((f) => f.exported && found.has(f.name)).map((f) => f.name);
}

describe('who may approve is one rule', () => {
  const files = grep(FACTS, ...SOURCES).filter((f) => new RegExp(FACTS).test(code(f)));

  it('every file that decides, or counts who could, asks idMayDecide or is named with its reason', () => {
    expect(files.length).toBeGreaterThan(10);
    expect(files.filter((f) => !asks(f)).sort()).toEqual(Object.keys(NEED_NOT).sort());
  });

  it('every shared helper on those facts is placed as a judge, a count or apart', () => {
    const derived = [...new Set([...files, ...grep('idMayDecide\\(', ...SOURCES)])]
      .flatMap((f) => helpersOf(f).map((name) => `${f}#${name}`)).sort();
    expect(derived).toEqual([...JUDGES, ...COUNTS, ...Object.keys(APART)].sort());
  });

  it('every caller of a count asks the rule for the user acting', () => {
    const calls = COUNTS.flatMap((key) => {
      const [home, name] = key.split('#') as [string, string];
      return grep(`\\b${name}\\(`, ...SOURCES).filter((f) => f !== home && new RegExp(`\\b${name}\\(`).test(code(f))).map((f) => `${f} calls ${name}`);
    });
    expect(calls).toContain(`${S}/payroll/taxDirectiveLeaverUndo.ts calls anotherApproverBlocks`);
    expect(calls.filter((c) => !asks(c.split(' calls ')[0]!))).toEqual([]);
  });

  it('a file that reads the members\' roles and approves a document asks the rule, or is named with its reason', () => {
    const ROLES = /\bcompany_users\b|\bcompanyRole\b/;
    /** A statement writing 'approved', or an UPDATE setting a status it was handed. */
    const APPROVES = /\b(?:UPDATE|INSERT\s+INTO)\s+[\w.]+[^`]*?'approved'|\bUPDATE\s+[\w.]+(?:\s+\w+)?\s+SET\b[^`]*?\bstatus\s*=\s*\$\{/i;
    const APART_FROM_IT = ['pages/api/accounting/netcash/status.ts']; // the bank's answer on a file already sent
    const flagged = (text: string) => ROLES.test(text) && APPROVES.test(text) && !/\bidMayDecide\b/.test(text);
    const own = 'sql`SELECT role FROM company_users WHERE user_id = ${u}`; sql`UPDATE supplier_invoices si SET ';
    expect([flagged(`${own}status = 'approved'`), flagged(`${own}approved_by = 1, status = ${'${next}'}`)]).toEqual([true, true]);
    expect([flagged(`${own}status = 'draft'`), flagged(`idMayDecide(u); ${own}status = 'approved'`)]).toEqual([false, false]);
    expect(grep('company_users|companyRole', ...SOURCES).filter((f) => flagged(code(f)))).toEqual(APART_FROM_IT);
  });

  it('nobody writes the rule out again: the shape of an id is tested only by the helper', () => {
    const again = files.filter((f) => !f.endsWith('/approvalRank.ts') && /isValidUUID\(|UUID_RE\b|\[0-9a-f\]\{8\}/.test(code(f)));
    expect(again).toEqual([]);
  });

  it('every writer of a time entry\'s authors goes through timeEntryAuthor (the previous release casts that list to uuid[])', () => {
    const writers = grep('(INTO|UPDATE) time_entries', 'src/*.ts', 'pages/*.ts');
    const adds = writers.flatMap((f) => [...code(f).matchAll(/(?:INTO|UPDATE) time_entries[^`]*?approval_add_author\([^,]+, \$\{([^}]*)\}/g)]
      .map((m) => `${f}: ${m[1]}`));
    expect(adds).toHaveLength(3);
    expect(adds.filter((a) => !a.includes(': timeEntryAuthor('))).toEqual([]);
  });
});
