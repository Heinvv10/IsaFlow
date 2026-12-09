// RS wave-6 sandbox runner (untracked, local to the re-score worktree). Logs both QA users into the run's sandbox and
// hands them to RS6_SCRIPT (default export (ctx) => result), whose result goes to RS6_OUT. Same guards as the rubric harness.
import { test } from '@playwright/test';
import fs from 'node:fs';
import { APPROVER_EMAIL, REQUESTER_EMAIL, EmailInterceptTally, isEmailRoute, isSwitchCompanyRoute } from './_rubricGuard';
import { approverInSandbox, assertWriteScope, checkEnvironment, loadAverage, requesterInSandbox } from './_rubricSession';

test.setTimeout(40 * 60_000);
test('rs6 sandbox', async ({ browser, baseURL }) => {
  const env = checkEnvironment(baseURL);
  const { api, sandbox } = await requesterInSandbox(env);
  const approver = process.env.RS6_APPROVER ? await approverInSandbox(env, sandbox) : (undefined as never);
  const tally = new EmailInterceptTally();
  const blocked: string[] = [];
  const mk = async (a: typeof api) => {
    const c = await browser.newContext({ baseURL: env.baseURL, storageState: await a.ctx.storageState(), serviceWorkers: 'block', viewport: { width: 1568, height: 900 } });
    c.setDefaultTimeout(30_000); c.setDefaultNavigationTimeout(120_000);
    c.on('request', (r) => tally.onRequest(r.url()));
    await c.route((u) => isEmailRoute(u.href), async (route) => { tally.onFulfilled(); await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { sent: true, captured: true } }) }); });
    await c.route((u) => isSwitchCompanyRoute(u.href), async (route) => { blocked.push(new Date().toISOString()); await route.abort('blockedbyclient'); });
    return c;
  };
  const context = await mk(api);
  const out: Record<string, unknown> = { at: new Date().toISOString(), load: loadAverage(), sandbox };
  try {
    await assertWriteScope(api, REQUESTER_EMAIL, sandbox);
    if (approver) await assertWriteScope(approver, APPROVER_EMAIL, sandbox);
    const mod = await import(process.env.RS6_SCRIPT!);
    out.result = await mod.default({ api, approver, context, sandbox, env, tally, blocked, assertScope: () => assertWriteScope(api, REQUESTER_EMAIL, sandbox) });
  } catch (e) { out.error = String(e).slice(0, 1500); }
  out.blockedSwitches = blocked; out.emailIntercept = { seen: tally.seen, fulfilled: tally.fulfilled }; out.loadEnd = loadAverage();
  fs.writeFileSync(process.env.RS6_OUT!, JSON.stringify(out, null, 1));
  await context.close(); if (approver) await approver.dispose(); await api.dispose();
});
