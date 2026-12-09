/**
 * GitHub's CI job must run `bun run ci`, and must not be able to quietly skip it (R-052).
 *
 * .github/workflows/ci.yml once hand-listed five of run-ci.sh's gates, so every
 * gate added afterwards ran only locally and a PR merged green while failing
 * them. The workflow now calls run-ci.sh. This rule keeps it that way.
 *
 * WHY AN EXACT ALLOW-LIST, NOT A SEARCH. The first version grepped for a line
 * reading `run: bun run ci`. Two blind reviewers got a green job past it nine
 * different ways:
 *   - `if: false` on the step or the job;
 *   - `shell: cat {0}`;
 *   - `CI_SKIP_BUILD` in env;
 *   - an earlier step rewriting run-ci.sh;
 *   - dropping the pull_request trigger, or adding `paths-ignore`;
 *   - a quoted `"continue-on-error"`;
 *   - the line parked in a decoy job.
 * Later rounds found more: install lifecycle scripts (root, workspace member
 * or trusted dependency) rewriting run-ci.sh, which the install step's
 * `--ignore-scripts` closes as a class; pre/post hooks on `ci` or on any
 * script run-ci.sh calls, which are refused by prefix, not by name; `branches: [master, '!master']`; and a `runs-on` label no
 * runner has (queued forever, never red). All are refused below.
 * Any search admits the shape it did not think of. So the gate jobs (route,
 * static, velo and the required `quality` aggregator:
 * workflowGateJobs.ts),
 * the triggers and package.json's `ci` script are compared against the ONE
 * shape that is known to run every gate, and anything else is refused. To
 * change a job, change this rule in the same PR, where a reviewer will see it.
 * Since 2026-10-30 the gates run in two groups (`bun run ci static` on
 * GitHub-hosted runners, `bun run ci velo` on velo); run-ci.sh still holds the
 * one list, and "Type Check, Lint & Test" passes only when both groups did.
 * Since 2026-11-14 each group runs hosted as a matrix of parts
 * (`bun run ci static 2/3`); run-ci.sh decides which gates a part runs.
 *
 * WHAT IT CANNOT DO:
 *   - On GitHub it runs inside the workflow it checks, so it cannot catch a
 *     workflow that stops running it. It is enforced by the local `bun run ci`
 *     and the pre-push hook.
 *   - It cannot make a red check block a merge. The repo has no required
 *     status checks; see docs/audits/remediation/R-052/fix.md.
 *   - It does not read run-ci.sh, nor the BODIES of the package scripts it
 *     calls (`"lint": "true"`). An edit there that skips a gate is a
 *     code-review matter. run-ci.sh itself skips on purpose in two places,
 *     each decided by a unit-tested script that runs everything on any doubt:
 *     every gate on a push that is an already-tested merge-queue merge
 *     (mq-merge-already-tested.ts), and the integration step on a
 *     Markdown-only change (integration/scope.ts).
 *   - The hosted-only `bunx playwright install` step runs dependency code from
 *     node_modules between install and the gate, which --ignore-scripts does
 *     not cover. A PR that changes package.json/bun.lock controls that code at
 *     gate time anyway (the tests import it), so this adds no capability.
 *   - It does not pin golden-chunks' steps or golden-lane's runs-on.
 *   - It cannot keep the advisory prod-schema job's dump out of its log: that
 *     job runs the branch's own phase-a.sh with the private dump on disk, so a
 *     PR from this repo that edits the script can print it. What is pinned is
 *     the job's shape (ADVISORY_JOB below); the script is a code-review matter.
 *   - It cannot protect the runner. The self-hosted runner persists between
 *     jobs and its user owns ~/.bun/bin, so any job (golden-chunks, another
 *     workflow) could replace bun for every later run. A bunfig.toml preload
 *     is refused by run-ci.sh's `no-bunfig` step, in bash, not here.
 */

import {
  CHECKOUT, JOB_PERMISSIONS, LIGHT_RUNS_ON, QUALITY_JOB, QUALITY_NAME, checkGateJobs, extraKeys, isObj, partName, sameList, sameMap, type Obj,
} from './workflowGateJobs';

export { QUALITY_JOB };
export const CI_SCRIPT = 'bash scripts/ci/run-ci.sh';
/**
 * Every `bun run X` inside run-ci.sh (type-check, lint, test:unit, build, ...)
 * runs `preX`/`postX` first/after, and a pretype-check can defuse every later
 * bash gate. Naming hooks one by one is the arms race this rule exists to end,
 * so ANY pre/post-prefixed script is refused. `prepare` is the one existing
 * script with that prefix; it is an npm lifecycle name, not a hook of `pare`,
 * and --ignore-scripts keeps it from running in the job.
 */
const HOOK_PREFIX = /^(pre|post)/;
const ALLOWED_PREFIXED = new Set(['prepare']);
/**
 * A concurrency group shared with other refs ends the check CANCELLED, never
 * red, and this repo has merged on cancelled checks. Pinned exactly.
 */
const CONCURRENCY = { group: 'ci-${{ github.ref }}', 'cancel-in-progress': true };
/**
 * Concurrency groups are repo-wide, across workflows: any other job or
 * workflow that takes the ci- group cancels the gate jobs. Scanning group
 * strings is another arms race, so the SET is fixed instead: ci.yml is the
 * only workflow file, its jobs are exactly these, golden-paths keeps its own
 * group (on velo per ref, with a -queue one for runs the merge queue waits on,
 * chosen by golden-lane; a per-run one when hosted), and no other job takes
 * one. A new workflow or job means changing this rule in review.
 *
 * golden-chunks is the job that takes the group (a matrix: hosted six chunks, each with the chunk number in
 * its group, because a group holds one running and one pending job and chunks sharing one would cancel each
 * other; velo the single entry 0). golden-paths, the required check, only aggregates the chunks.
 *
 * On velo the golden group is per ref, not one group for every ref: the suite
 * writes to a Golden Paths slot company (ci.yml maps the runner to one, and a
 * runner runs one job at a time), so runs of different refs may overlap on
 * different runners. The group only stops two golden runs of one ref from
 * running at once. It must stay clear of the `ci-` prefix and never cancel.
 */
export const WORKFLOW_FILES = ['ci.yml'];
const JOBS = ['route', 'static', 'velo', QUALITY_JOB, 'golden-lane', 'golden-chunks', 'golden-paths', 'prod-schema'];
/**
 * The ONE job allowed to fail without failing the run: "Migrations on prod
 * schema (advisory)" (scripts/ci/prod-baseline/phase-a.sh). It is advisory
 * until made blocking, so it must keep `continue-on-error: true`, and the
 * required jobs' `needs` (pinned exactly, above and in workflowGateJobs.ts)
 * do not name it. It reads a private dump of production's schema with the
 * deploy key PROD_SCHEMA_READ_KEY in a public repo's run, so its shape is
 * pinned too: GitHub-hosted only (the key and the dump never reach velo's
 * persistent runners), no `permissions` of its own (it keeps the workflow's
 * contents: read), and its only actions are checkout without persisted
 * credentials, the pinned setup-bun, and caches of bun's download cache and
 * the apt .debs; no artifact upload, and no cache of anything else (the dump).
 * Any other job with continue-on-error, or this one under another id, name or
 * shape, is refused.
 */
const ADVISORY_JOB = 'prod-schema';
const ADVISORY_NAME = 'Migrations on prod schema (advisory)';
const ADVISORY_KEYS = ['name', 'runs-on', 'timeout-minutes', 'continue-on-error', 'steps'];
const ADVISORY_RUNS_ON = 'ubuntu-24.04';
const MAX_ADVISORY_TIMEOUT = 30;
const ADVISORY_CACHE_PATHS = ['~/.bun/install/cache', '~/apt-debs/*.deb'];
const SETUP_BUN = 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6';
const PROD_SCHEMA_REPO = 'Heinvv10/isaflow-prod-schema';
/**
 * On velo (CI_HOSTED=off) the slot companies need the per-ref groups; on a
 * hosted runner the run has a database of its own and takes a group of its own
 * (the run id), so hosted runs neither wait for each other nor cancel each other.
 */
const GOLDEN_PATHS_CONCURRENCY = {
  group: "${{ vars.CI_HOSTED == 'off' && format('golden-paths-{0}{1}', github.ref, needs.golden-lane.outputs.lane == 'queue' && '-queue' || '') || format('golden-paths-hosted-{0}-{1}', github.run_id, matrix.chunk) }}",
  'cancel-in-progress': false,
};
/**
 * The token every job gets. With `actions: write` any job (golden-paths
 * included) could `gh run cancel` the run. Pinned at the top level. A job may
 * set exactly JOB_PERMISSIONS and nothing else.
 */
const PERMISSIONS = { contents: 'read' };
/**
 * Golden chunks' timeout, an expression of exactly this shape: [velo] when CI_HOSTED=off, else [hosted]. Velo runs
 * the whole suite in one job: 43-58 min on green runs (2026-11-13), and 60 cancelled merge-queue batches, so its
 * floor is 90. A hosted chunk is ~2.5 min of setup and ~10 min of tests, so its floor is 30. A job that cannot
 * finish ends cancelled, never red.
 */
const GOLDEN_TIMEOUT_SHAPE = /^\$\{\{ vars\.CI_HOSTED == 'off' && (\d+) \|\| (\d+) \}\}$/;
const MIN_GOLDEN_VELO_TIMEOUT = 90;
const MIN_GOLDEN_HOSTED_TIMEOUT = 30;
const GOLDEN_CHUNKS_NAME = "${{ matrix.chunk == 0 && 'Golden Paths (whole suite)' || format('Golden chunk {0} of 6', matrix.chunk) }}";
const GOLDEN_STRATEGY = { 'fail-fast': false, matrix: { chunk: "${{ fromJSON(vars.CI_HOSTED == 'off' && '[0]' || '[1,2,3,4,5,6]') }}" } };
/** The required check only aggregates the chunks; skipped, or passing on a red chunk, it would let a red suite merge. */
const GOLDEN_AGG_ENV = {
  CHUNKS: '${{ needs.golden-chunks.result }}',
  EXPECTED: "${{ vars.CI_HOSTED == 'off' && '0' || '1 2 3 4 5 6' }}",
  ...Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((n) => [`C${n}`, `\${{ needs.golden-chunks.outputs.c${n} }}`])),
};
/** On a red suite the step names each chunk's red specs (log and step summary); it still ends on the verdict line. */
const GOLDEN_AGG_RUN = [
  'echo "golden-chunks=$CHUNKS"',
  'if [ "$CHUNKS" != "success" ]; then',
  '  {',
  '    echo "## Golden Paths failed (golden-chunks=$CHUNKS)"',
  '    for n in $EXPECTED; do',
  '      v="C$n"; v="${!v}"',
  '      case "$v" in',
  '        passed) ;;',
  '        "") echo "- chunk $n: no report (cancelled, timed out or never ran)" ;;',
  "        *) echo \"- chunk $n: $(printf '%s\\n' \"$v\" | head -n 1)\"; printf '%s\\n' \"$v\" | tail -n +2 | sed 's/^/    - /' ;;",
  '      esac',
  '    done',
  '  } | tee -a "$GITHUB_STEP_SUMMARY"',
  'fi',
  '[ "$CHUNKS" = "success" ]',
].join('\n');
/**
 * Every job's name, exactly. The merge queue and mq-merge-already-tested.ts
 * read the two required checks by NAME (a later run of the same name wins), and
 * the run is read by job name, so a decoy
 * that renders one of these names, literally or through a `${{ }}` expression,
 * could stand in for it. Pinning all of them closes that class.
 */
const JOB_NAMES: Record<string, string> = {
  route: 'CI route',
  static: partName('Static gates'),
  velo: partName('Browser & integration'),
  [QUALITY_JOB]: QUALITY_NAME,
  'golden-lane': 'Golden Paths lane',
  'golden-chunks': GOLDEN_CHUNKS_NAME,
  'golden-paths': 'Golden Paths E2E (blocking)',
  [ADVISORY_JOB]: ADVISORY_NAME,
};

function checkTrigger(on: Obj, event: string, errors: string[]): void {
  const t = on[event];
  if (!isObj(t)) {
    errors.push(`on.${event} is missing; the gate must run on every ${event} to master`);
    return;
  }
  const extra = extraKeys(t, ['branches']);
  if (extra.length) errors.push(`on.${event} sets ${extra.join(', ')}; only \`branches\` is allowed (paths/types filters skip the gate)`);
  // Exactly [master]: GitHub reads a later '!master' as excluding it again.
  if (!sameList(t.branches, ['master'])) errors.push(`on.${event}.branches must be exactly [master]`);
}

function checkGoldenChunks(gc: unknown, errors: string[]): void {
  const job = isObj(gc) ? gc : {};
  const extra = extraKeys(job, ['name', 'needs', 'if', 'runs-on', 'strategy', 'timeout-minutes', 'concurrency', 'permissions', 'outputs', 'steps']);
  if (extra.length) errors.push(`jobs.golden-chunks sets ${extra.join(', ')}; continue-on-error/env/defaults can report a red chunk as a success`);
  const gpc = job.concurrency;
  if (!isObj(gpc) || extraKeys(gpc, Object.keys(GOLDEN_PATHS_CONCURRENCY)).length
    || gpc.group !== GOLDEN_PATHS_CONCURRENCY.group || gpc['cancel-in-progress'] !== GOLDEN_PATHS_CONCURRENCY['cancel-in-progress']) {
    errors.push(`jobs.golden-chunks.concurrency must be exactly ${JSON.stringify(GOLDEN_PATHS_CONCURRENCY)}; taking the workflow's own group deadlocks and cancels the run`);
  }
  // Hosted unless CI_HOSTED=off, like golden-lane: a label set no runner has queues forever and never goes red.
  if (job['runs-on'] !== LIGHT_RUNS_ON) {
    errors.push(`jobs.golden-chunks.runs-on must be exactly ${LIGHT_RUNS_ON}; any other label set can queue forever and never go red`);
  }
  const strategy = job.strategy;
  const matrix = isObj(strategy) ? strategy.matrix : undefined;
  if (!isObj(strategy) || extraKeys(strategy, Object.keys(GOLDEN_STRATEGY)).length || strategy['fail-fast'] !== false
    || !isObj(matrix) || extraKeys(matrix, ['chunk']).length || matrix.chunk !== GOLDEN_STRATEGY.matrix.chunk) {
    errors.push(`jobs.golden-chunks.strategy must be exactly ${JSON.stringify(GOLDEN_STRATEGY)}; another matrix drops chunks, and fail-fast cancels the rest`);
  }
  const m = typeof job['timeout-minutes'] === 'string' ? GOLDEN_TIMEOUT_SHAPE.exec(job['timeout-minutes']) : null;
  if (!m || Number(m[1]) < MIN_GOLDEN_VELO_TIMEOUT || Number(m[2]) < MIN_GOLDEN_HOSTED_TIMEOUT) {
    errors.push(`jobs.golden-chunks.timeout-minutes must be \${{ vars.CI_HOSTED == 'off' && N || M }} with N >= ${MIN_GOLDEN_VELO_TIMEOUT} (velo runs the whole suite, 43-58 min) and M >= ${MIN_GOLDEN_HOSTED_TIMEOUT} (a hosted chunk); a job that cannot finish ends cancelled, never red`);
  }
}

function checkGoldenAggregate(gp: unknown, errors: string[]): void {
  const job = isObj(gp) ? gp : {};
  const extra = extraKeys(job, ['name', 'needs', 'if', 'runs-on', 'timeout-minutes', 'steps']);
  if (extra.length) errors.push(`jobs.golden-paths sets ${extra.join(', ')}; continue-on-error/env/permissions/strategy can turn a red suite green`);
  if (job.needs !== 'golden-chunks') errors.push('jobs.golden-paths.needs must be exactly `golden-chunks`');
  if (job.if !== '${{ always() }}') errors.push('jobs.golden-paths.if must be exactly ${{ always() }}; skipped, the required check counts as passed');
  if (job['runs-on'] !== LIGHT_RUNS_ON) errors.push(`jobs.golden-paths.runs-on must be exactly ${LIGHT_RUNS_ON}`);
  const steps = job.steps;
  const step = Array.isArray(steps) && steps.length === 1 ? (steps[0] as unknown) : undefined;
  if (!isObj(step) || extraKeys(step, ['name', 'env', 'run']).length || typeof step.run !== 'string'
    || step.run.trim() !== GOLDEN_AGG_RUN || !sameMap(step.env, GOLDEN_AGG_ENV)) {
    errors.push(`jobs.golden-paths.steps must be exactly one step: env ${JSON.stringify(GOLDEN_AGG_ENV)}, run:\n${GOLDEN_AGG_RUN}`);
  }
}

/** One `uses:` step of the advisory job: only the actions ADVISORY_JOB names, with those inputs. */
function advisoryUseOk(step: Obj): boolean {
  const uses = step.uses;
  const w = isObj(step.with) ? step.with : {};
  if (typeof uses !== 'string') return false;
  if (CHECKOUT.test(uses)) return w['persist-credentials'] === false;
  if (uses === SETUP_BUN) return sameMap(w, { 'bun-version': '1.3.9' });
  if (uses === 'actions/cache@v4') return typeof w.path === 'string' && ADVISORY_CACHE_PATHS.includes(w.path);
  return false;
}

function checkAdvisory(adv: unknown, errors: string[]): void {
  const job = isObj(adv) ? adv : {};
  const extra = extraKeys(job, ADVISORY_KEYS);
  if (extra.length) errors.push(`jobs.${ADVISORY_JOB} sets ${extra.join(', ')}; it may set only ${ADVISORY_KEYS.join(', ')} (no needs/if/permissions/concurrency/env)`);
  if (job['continue-on-error'] !== true) errors.push(`jobs.${ADVISORY_JOB}.continue-on-error must be exactly true; it is advisory, and a red result must not fail the run`);
  if (job['runs-on'] !== ADVISORY_RUNS_ON) errors.push(`jobs.${ADVISORY_JOB}.runs-on must be exactly ${ADVISORY_RUNS_ON}; production's schema and its deploy key stay off velo's persistent runners`);
  const t = job['timeout-minutes'];
  if (!Number.isInteger(t) || (t as number) < 1 || (t as number) > MAX_ADVISORY_TIMEOUT) {
    errors.push(`jobs.${ADVISORY_JOB}.timeout-minutes must be an integer from 1 to ${MAX_ADVISORY_TIMEOUT}`);
  }
  const steps = Array.isArray(job.steps) ? job.steps : [];
  if (!steps.length) errors.push(`jobs.${ADVISORY_JOB}.steps must be a non-empty list`);
  const bad = steps.map((s, i) => [s, i + 1] as const)
    .filter(([s]) => !isObj(s) || ('uses' in s && !advisoryUseOk(s)))
    .map(([, n]) => n);
  if (bad.length) {
    errors.push(`jobs.${ADVISORY_JOB} steps ${bad.join(', ')} use an action it may not: only actions/checkout@vN with persist-credentials: false, ${SETUP_BUN} (bun 1.3.9), and actions/cache@v4 of ${ADVISORY_CACHE_PATHS.join(' or ')} (nothing may upload or cache production's schema)`);
  }
  const fetches = steps.filter((s) => isObj(s) && isObj(s.with) && s.with.repository === PROD_SCHEMA_REPO).length;
  if (fetches !== 1) errors.push(`jobs.${ADVISORY_JOB} must check out ${PROD_SCHEMA_REPO} exactly once (it checks it out ${fetches} times)`);
}

/**
 * @param workflow ci.yml as parsed by js-yaml (YAML 1.2, so `on` stays a string key)
 * @param scripts package.json `scripts`
 * @param workflowFiles the file names in .github/workflows/
 * @returns one message per violation; empty means the workflow runs every gate
 */
export function checkWorkflowRunsCi(workflow: unknown, scripts: unknown, workflowFiles: string[]): string[] {
  const errors: string[] = [];
  if (!sameList([...workflowFiles].sort(), WORKFLOW_FILES)) {
    errors.push(`.github/workflows/ must hold only ${WORKFLOW_FILES.join(', ')} (it holds ${workflowFiles.join(', ') || 'nothing'}); another workflow can take the ci- concurrency group and cancel the gates`);
  }
  const pkg = isObj(scripts) ? scripts : {};
  if (pkg.ci !== CI_SCRIPT) {
    errors.push(`package.json scripts.ci must be exactly "${CI_SCRIPT}" (it is ${JSON.stringify(pkg.ci)})`);
  }
  const hooks = Object.keys(pkg).filter((k) => HOOK_PREFIX.test(k) && !ALLOWED_PREFIXED.has(k));
  if (hooks.length) errors.push(`package.json sets ${hooks.join(', ')}; bun runs pre<X>/post<X> around every \`bun run X\` inside the gate, so every pre/post-prefixed name is refused (a name that hooks nothing must be renamed, or allowed here in review)`);
  if (!isObj(workflow)) return [...errors, 'ci.yml is not a YAML mapping'];

  const topExtra = extraKeys(workflow, ['name', 'on', 'concurrency', 'permissions', 'jobs']);
  if (topExtra.length) errors.push(`ci.yml sets top-level ${topExtra.join(', ')}; env/defaults there reach the gate step`);
  const perms = workflow.permissions;
  if (!isObj(perms) || !sameList(Object.keys(perms), Object.keys(PERMISSIONS)) || perms.contents !== PERMISSIONS.contents) {
    errors.push(`ci.yml permissions must be exactly ${JSON.stringify(PERMISSIONS)}; a writable actions scope lets any job cancel the run`);
  }
  const conc = workflow.concurrency;
  if (!isObj(conc) || extraKeys(conc, Object.keys(CONCURRENCY)).length
    || conc.group !== CONCURRENCY.group || conc['cancel-in-progress'] !== CONCURRENCY['cancel-in-progress']) {
    errors.push(`ci.yml concurrency must be exactly ${JSON.stringify(CONCURRENCY)}; a group shared across refs cancels other PRs' checks instead of failing them`);
  }

  const on = workflow.on;
  if (!isObj(on)) errors.push('ci.yml has no `on` mapping');
  else {
    checkTrigger(on, 'pull_request', errors);
    checkTrigger(on, 'push', errors);
  }

  const jobs = workflow.jobs;
  if (isObj(jobs)) {
    if (!sameList(Object.keys(jobs), JOBS)) {
      errors.push(`ci.yml jobs must be exactly ${JOBS.join(', ')}; another job can take the ci- concurrency group and cancel the gates`);
    }
    const widened = Object.entries(jobs)
      .filter(([, j]) => isObj(j) && 'permissions' in j && !sameMap(j.permissions, JOB_PERMISSIONS))
      .map(([name]) => name);
    if (widened.length) errors.push(`jobs ${widened.join(', ')} set permissions other than exactly ${JSON.stringify(JOB_PERMISSIONS)}; a write scope lets a job cancel the run`);
    // A job with the wider read token must not leave it in .git/config, where
    // every later step (PR-authored tests, install scripts) can read it.
    const persisting = Object.entries(jobs)
      .filter(([, j]) => isObj(j) && 'permissions' in j && Array.isArray(j.steps) && j.steps.some((s) =>
        isObj(s) && typeof s.uses === 'string' && CHECKOUT.test(s.uses)
        && !(isObj(s.with) && s.with['persist-credentials'] === false)))
      .map(([name]) => name);
    if (persisting.length) errors.push(`jobs ${persisting.join(', ')} set permissions but check out without \`persist-credentials: false\`; the token would sit in .git/config for every later step`);
    checkGoldenChunks(jobs['golden-chunks'], errors);
    checkGoldenAggregate(jobs['golden-paths'], errors);
    checkAdvisory(jobs[ADVISORY_JOB], errors);
    const advisory = Object.entries(jobs)
      .filter(([name, j]) => name !== ADVISORY_JOB && isObj(j) && 'continue-on-error' in j).map(([name]) => name);
    if (advisory.length) errors.push(`jobs ${advisory.join(', ')} set continue-on-error; only ${ADVISORY_JOB} is advisory`);
    for (const [id, j] of Object.entries(jobs)) {
      const want = JOB_NAMES[id];
      if (want !== undefined && !(isObj(j) && j.name === want)) {
        errors.push(`jobs.${id}.name must be exactly "${want}"; required checks go by name`);
      }
    }
    const grouped = Object.entries(jobs).filter(([name, j]) => name !== 'golden-chunks' && isObj(j) && 'concurrency' in j).map(([name]) => name);
    if (grouped.length) errors.push(`jobs ${grouped.join(', ')} set concurrency; only golden-chunks may take a group (the ci- group would cancel the gates)`);
  }
  if (!isObj(jobs)) return [...errors, 'ci.yml has no `jobs` mapping'];
  errors.push(...checkGateJobs(jobs));
  return errors;
}
