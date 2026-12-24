/**
 * The four ci.yml jobs that together make the required "Type Check, Lint & Test"
 * check (R-052), each compared against its ONE allowed shape; see
 * workflowRunsCiRule.ts for why an exact allow-list and not a search.
 *
 *   route    GitHub-hosted (velo when repo variable CI_HOSTED=off); picks
 *            where `static` runs. Its output only chooses between the two
 *            label sets written out in static's runs-on, so a wrong value
 *            cannot strand static on a label no runner has.
 *   static   `bun run ci static <part>`, GitHub-hosted (or velo, as route
 *            says): hosted a matrix of three parts, on velo the one part 1/1.
 *   velo     `bun run ci velo <part>`, likewise: hosted five parts.
 *   quality  the required check: runs always() and passes only when route
 *            static and velo concluded success (a matrix job's result is
 *            success only when every part's was). A failed, cancelled,
 *            timed-out or skipped group or part makes it red, never green.
 * There is no velo fallback for a hosted job GitHub refuses to start: a job
 * pinned to velo's labels would queue forever once velo's runners are paused,
 * and the required check would never report. CI_HOSTED=off is the switch.
 */

export const QUALITY_JOB = 'quality';
export const QUALITY_NAME = 'Type Check, Lint & Test';
/**
 * The light jobs (route, quality) run where repo variable CI_HOSTED says:
 * GitHub-hosted unless it is `off`. Both label sets are written out, so no
 * value can strand them on a label no runner has.
 */
export const LIGHT_RUNS_ON = `\${{ vars.CI_HOSTED == 'off' && fromJSON('["self-hosted","linux","velo"]') || 'ubuntu-24.04' }}`;
/** The read scopes mq-merge-already-tested.ts needs; a read scope cannot cancel, rerun or write. */
export const JOB_PERMISSIONS = { contents: 'read', actions: 'read', 'pull-requests': 'read' };
export const CHECKOUT = /^actions\/checkout@v\d+$/;
/**
 * The only checkout inputs allowed: full history (the integration scope and the
 * merge check read it), and no token left in .git/config, where any test or
 * install script could read it.
 */
const CHECKOUT_WITH = { 'fetch-depth': 0, 'persist-credentials': false };
const INSTALL = 'bun install --frozen-lockfile --ignore-scripts';
/** The only env a gate step may set. CI_SKIP_BUILD / SKIP_CI would drop gates silently. */
const GATE_ENV = new Set(['CI_READ_TOKEN', 'DATABASE_URL', 'JWT_SECRET', 'NODE_ENV', 'TZ']);
/** Velo and production run in SAST and the date tests assert the local day; pinned so TZ cannot dodge them. */
const GATE_TZ = 'Africa/Johannesburg';
/** CI_READ_TOKEN must be the job's own token: the merge check trusts what the API answers. */
const CI_READ_TOKEN = '${{ github.token }}';
const MIN_QUALITY_TIMEOUT = 2;

const HOSTED = "needs.route.outputs.hosted == 'true'";
const STATIC_RUNS_ON = `\${{ fromJSON(${HOSTED} && '"ubuntu-24.04"' || '["self-hosted","linux","velo"]') }}`;
/**
 * A timeout too short to finish ends the job cancelled. quality turns that red,
 * but a red check that only ever times out blocks every PR, so both are pinned
 * exactly (hosted: one part, about 2x its measured time plus setup; velo: the
 * whole group). See ci.yml for the arithmetic.
 */
const STATIC_TIMEOUT = `\${{ ${HOSTED} && 40 || 75 }}`;
const VELO_TIMEOUT = `\${{ ${HOSTED} && 45 || 90 }}`;
/**
 * The parts each group runs in (run-ci.sh's PART/PARTS argument), pinned
 * exactly: a dropped or repeated entry would skip a share of the gates, and
 * fail-fast would cancel the other parts of a red run. On velo, one part 1/1:
 * the whole group, as before the split.
 */
const partsMatrix = (parts: number): string => {
  const hosted = Array.from({ length: parts }, (_, i) => `"${i + 1}/${parts}"`).join(',');
  return `\${{ fromJSON(${HOSTED} && '[${hosted}]' || '["1/1"]') }}`;
};
const STATIC_PARTS = 3;
const VELO_PARTS = 5;
const STRATEGY: Record<string, Obj> = {
  static: { 'fail-fast': false, matrix: { part: partsMatrix(STATIC_PARTS) } },
  velo: { 'fail-fast': false, matrix: { part: partsMatrix(VELO_PARTS) } },
};
/** The job name per part; 1/1 (velo) keeps the name the group had before the split. */
export const partName = (base: string): string =>
  `\${{ matrix.part == '1/1' && '${base}' || format('${base}, part {0}', matrix.part) }}`;
/**
 * route's one step. It may run on velo before static (which may run on velo
 * too), so an unpinned step could replace the runner's bun before any gate
 * ran. Pinned exactly, like quality's. It reads no repo file, so no checkout.
 */
const ROUTE_STEP_ENV = { CI_HOSTED: '${{ vars.CI_HOSTED }}' };
const ROUTE_STEP_RUN = [
  'if [ "$CI_HOSTED" = "off" ]; then',
  '  echo "[route] velo: repo variable CI_HOSTED=off"',
  '  echo "hosted=false" >> "$GITHUB_OUTPUT"',
  'else',
  '  echo "[route] GitHub-hosted"',
  '  echo "hosted=true" >> "$GITHUB_OUTPUT"',
  'fi',
].join('\n');
const HOSTED_IF = "${{ runner.environment == 'github-hosted' }}";
type HostedStep = { uses: string; with: Record<string, unknown> } | { run: string; id?: string };
/**
 * The hosted-only steps before install, in order, exactly; setup-bun pinned to a commit (third-party). Then the
 * group's apt steps: what velo has and the group spawns (static: gs, qpdf; velo: PostgreSQL 16 + pgvector, LibreOffice, poppler, qpdf). Each install
 * is bounded with retries (apt: update 90 s + install 240 s per attempt, 3 attempts; playwright 15 min, one retry after a bounded wait for the apt/dpkg locks): a slow-but-alive mirror
 * stalled Browser & integration 37-46 min three times on 6 Nov, and a 600 s x 2 bound still failed 7+ jobs on 18 Nov, which the Acquire
 * timeouts (dead connections only) do not catch. The apt steps: the week (cache rotation), actions/cache of the downloaded .debs
 * (a hit skips the mirror; apt verifies every .deb against the signed index, so a poisoned cache cannot install anything), the required install,
 * and velo's best-effort LibreOffice install. Each retry rotates the mirror (a stall was always on one mirror's 43 MB libreoffice-core).
 */
const HOSTED_TOOLS: HostedStep[] = [
  { uses: 'actions/setup-node@v6', with: { 'node-version': 20 } },
  { uses: 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6', with: { 'bun-version': '1.3.9' } },
  {
    uses: 'actions/cache@v4',
    with: {
      path: '~/.bun/install/cache',
      key: "bun-${{ runner.os }}-${{ hashFiles('bun.lock') }}",
      'restore-keys': 'bun-${{ runner.os }}-',
    },
  },
];
/** Required packages (a failed install fails the job) and best-effort ones (a failed install warns; their suites skip without them). */
const APT_PACKAGES: Record<string, { required: string; optional?: string }> = {
  static: { required: 'ghostscript qpdf' },
  velo: { required: 'postgresql-16 postgresql-16-pgvector poppler-utils qpdf', optional: 'libreoffice-calc-nogui' },
};
/** A retry must not hit the mirror that stalled: attempt 2 uses archive.ubuntu.com alone, attempt 3 the Azure mirror, then archive.ubuntu.com. */
const APT_MIRROR_FN = [
  'apt_mirror() { case "$1" in',
  "  2) printf '%s\\n' http://archive.ubuntu.com/ubuntu/ | sudo tee /etc/apt/apt-mirrors.txt >/dev/null;;",
  "  3) printf '%s\\n' http://azure.archive.ubuntu.com/ubuntu/ http://archive.ubuntu.com/ubuntu/ | sudo tee /etc/apt/apt-mirrors.txt >/dev/null;;",
  '  esac; }',
];
/** A failed or stalled `apt-get update` only warns: the install still runs from the restored .deb cache and existing lists, and alone decides the attempt. */
const aptInstall = (pkgs: string): string => `sudo timeout 90 apt-get update -q -o Acquire::Retries=3 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 || echo '::warning::apt-get update failed; installing from the cache and existing lists'; { sudo timeout 240 apt-get install -y -q --no-install-recommends -o Acquire::Retries=3 -o Dir::Cache::Archives="$HOME/apt-debs" ${pkgs}; }`;
const APT_RETRY = "echo '::warning::apt install stalled or failed; retrying'; sudo dpkg --configure -a; done";
/**
 * The apt steps of a group, exactly: week bucket, .deb cache, the required install (the `locale-gen` tail is the velo group's, for the
 * integration clusters), and for velo the best-effort LibreOffice install: its two suites skip without soffice, so a stalled mirror warns
 * (annotation + job summary) instead of failing the part. It then drops the downloaded .debs so a partial set is not cached for the week.
 */
function hostedApt(group: string): HostedStep[] {
  const { required, optional } = APT_PACKAGES[group];
  const prefix = `apt-\${{ runner.os }}-${[required, optional].filter(Boolean).join(' ').split(' ').join('+')}-`;
  const run = [
    'echo \'Acquire::Retries "3"; Acquire::http::Timeout "30"; Acquire::https::Timeout "30";\' | sudo tee /etc/apt/apt.conf.d/99ci-timeouts >/dev/null',
    "echo 'http://archive.ubuntu.com/ubuntu/' | sudo tee -a /etc/apt/apt-mirrors.txt >/dev/null",
    'mkdir -p "$HOME/apt-debs/partial"',
    'sudo chmod -R a+rwX "$HOME/apt-debs"',
    ...APT_MIRROR_FN,
    `for i in 1 2 3; do apt_mirror "$i"; ${aptInstall(required)} && break; [ "$i" = 3 ] && exit 1; ${APT_RETRY}`,
    ...(group === 'velo' ? ['sudo locale-gen en_US.UTF-8'] : []),
  ].join('\n');
  const steps: HostedStep[] = [
    { id: 'aptweek', run: 'echo "week=$(date -u +%G-%V)" >> "$GITHUB_OUTPUT"' },
    {
      uses: 'actions/cache@v4',
      with: { path: '~/apt-debs/*.deb', key: `${prefix}\${{ steps.aptweek.outputs.week }}`, 'restore-keys': prefix },
    },
    { run },
  ];
  if (optional) {
    steps.push({
      run: [
        ...APT_MIRROR_FN,
        `for i in 1 2 3; do apt_mirror "$i"; ${aptInstall(optional)} && exit 0; ${APT_RETRY}`,
        'rm -f "$HOME"/apt-debs/*.deb',
        "echo '::warning::libreoffice install failed; soffice tests will skip'",
        "echo '### LibreOffice install failed: the soffice suites (xlsxNormaliseScanNames, budget-grid-import-libreoffice) skip in this part' >> \"$GITHUB_STEP_SUMMARY\"",
      ].join('\n'),
    });
  }
  return steps;
}
const HOSTED_APT: Record<string, HostedStep[]> = { static: hostedApt('static'), velo: hostedApt('velo') };
/**
 * Hosted-only, between install and the gate: Chromium at the locked playwright's revision. A stalled first try leaves its root apt-get
 * running (timeout cannot end it), so the retry waits, at most 30 x 10 s, until the apt lists lock is free and dpkg repairs cleanly.
 */
const PLAYWRIGHT_INSTALL = [
  'for i in 1 2; do',
  '  timeout 900 bunx playwright install --with-deps chromium && break',
  '  [ "$i" = 2 ] && exit 1',
  "  echo '::warning::playwright install stalled or failed; waiting for the apt/dpkg locks, then retrying once'",
  '  for w in $(seq 30); do',
  '    ! sudo fuser -s /var/lib/apt/lists/lock && sudo dpkg --configure -a && break',
  "    [ \"$w\" = 30 ] && { echo '::error::apt/dpkg still locked, or dpkg --configure -a still failing, after 5 minutes; not retrying playwright install'; exit 1; }",
  '    sleep 10',
  '  done',
  'done',
].join('\n');
const HOSTED_AFTER_INSTALL: HostedStep[] = [{ run: PLAYWRIGHT_INSTALL }];

const QUALITY_NEEDS = ['route', 'static', 'velo'];
const QUALITY_IF = '${{ always() }}';
const QUALITY_ENV = {
  ROUTE: '${{ needs.route.result }}',
  STATIC: '${{ needs.static.result }}',
  VELO: '${{ needs.velo.result }}',
};
const QUALITY_RUN = [
  'echo "route=$ROUTE static=$STATIC velo=$VELO"',
  '[ "$ROUTE" = "success" ] && [ "$STATIC" = "success" ] && [ "$VELO" = "success" ]',
].join('\n');

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export function sameList(v: unknown, want: string[]): boolean {
  return Array.isArray(v) && v.length === want.length && v.every((x, i) => x === want[i]);
}

export function extraKeys(o: Obj, allowed: string[]): string[] {
  return Object.keys(o).filter((k) => !allowed.includes(k));
}

export function sameMap(v: unknown, want: Record<string, unknown>): boolean {
  return isObj(v) && sameList(Object.keys(v).sort(), Object.keys(want).sort())
    && Object.entries(want).every(([k, x]) => v[k] === x);
}

function checkCheckout(step: unknown, at: string, errors: string[]): void {
  if (!isObj(step) || extraKeys(step, ['uses', 'with']).length || typeof step.uses !== 'string'
    || !CHECKOUT.test(step.uses) || (step.with !== undefined && !sameMap(step.with, CHECKOUT_WITH))) {
    errors.push(`${at} must be only \`uses: actions/checkout@vN\`, optionally \`with: {fetch-depth: 0, persist-credentials: false}\``);
  }
}

function checkGateStep(step: unknown, run: string, at: string, errors: string[]): void {
  if (!isObj(step) || extraKeys(step, ['name', 'run', 'env']).length || typeof step.run !== 'string' || step.run.trim() !== run) {
    errors.push(`${at} must be only \`run: ${run}\` (+ name, env); if/shell/continue-on-error/working-directory are refused`);
    return;
  }
  if (step.env === undefined) return;
  const env = step.env;
  const bad = isObj(env) ? Object.keys(env).filter((k) => !GATE_ENV.has(k)) : ['<not a mapping>'];
  if (bad.length) errors.push(`${at}'s env sets ${bad.join(', ')}; only ${[...GATE_ENV].join(', ')} are allowed`);
  if (isObj(env) && 'TZ' in env && env.TZ !== GATE_TZ) errors.push(`${at}'s TZ must be exactly ${GATE_TZ}`);
  if (isObj(env) && 'CI_READ_TOKEN' in env && env.CI_READ_TOKEN !== CI_READ_TOKEN) {
    errors.push(`${at}'s CI_READ_TOKEN must be exactly ${CI_READ_TOKEN}`);
  }
}

function checkHostedStep(step: unknown, want: HostedStep, at: string, errors: string[]): void {
  const ok = isObj(step) && step.if === HOSTED_IF && ('uses' in want
    ? !extraKeys(step, ['if', 'uses', 'with']).length && step.uses === want.uses && sameMap(step.with, want.with)
    : !extraKeys(step, ['if', 'name', 'run', 'id']).length && typeof step.run === 'string' && step.run.trim() === want.run && step.id === want.id);
  if (!ok) errors.push(`${at} must be exactly \`if: ${HOSTED_IF}\`, ${JSON.stringify(want)}`);
}

/** checkout, [hosted setup], install, [hosted browsers], `bun run ci <group>`: nothing else, in that order. */
function checkGateSteps(id: string, allSteps: unknown, group: string, hosted: boolean, errors: string[]): void {
  const run = `bun run ci ${group} \${{ matrix.part }}`;
  const before = hosted ? [...HOSTED_TOOLS, ...HOSTED_APT[group]] : [];
  const after = hosted ? HOSTED_AFTER_INSTALL : [];
  const want = 3 + before.length + after.length;
  const shape = `checkout,${hosted ? ' the hosted-only setup-node/setup-bun/cache/apt steps,' : ''} \`${INSTALL}\`,${hosted ? ' the hosted-only browser install,' : ''} \`${run}\``;
  const steps = allSteps;
  if (!Array.isArray(steps) || steps.length !== want) {
    errors.push(`jobs.${id}.steps must be exactly: ${shape}`);
    return;
  }
  checkCheckout(steps[0], `jobs.${id} step 1`, errors);
  before.forEach((s, i) => checkHostedStep(steps[1 + i], s, `jobs.${id} step ${2 + i}`, errors));
  const at = 1 + before.length;
  const install = steps[at] as unknown;
  if (!isObj(install) || extraKeys(install, ['name', 'run']).length || install.run !== INSTALL) {
    errors.push(`jobs.${id} step ${at + 1} must be only \`run: ${INSTALL}\` (install scripts or a step before the gate can rewrite what it runs)`);
  }
  after.forEach((s, i) => checkHostedStep(steps[at + 1 + i], s, `jobs.${id} step ${at + 2 + i}`, errors));
  checkGateStep(steps[want - 1], run, `jobs.${id} gate step`, errors);
}

function checkTimeout(id: string, job: Obj, min: number, errors: string[]): void {
  const t = job['timeout-minutes'];
  if (!Number.isInteger(t) || (t as number) < min) {
    errors.push(`jobs.${id}.timeout-minutes must be an integer >= ${min}; a job that cannot finish ends cancelled`);
  }
}

function checkLightRunsOn(id: string, job: Obj, errors: string[]): void {
  if (job['runs-on'] !== LIGHT_RUNS_ON) {
    errors.push(`jobs.${id}.runs-on must be exactly ${LIGHT_RUNS_ON}; any other label set can queue forever and never go red`);
  }
}

function checkRoute(job: Obj, errors: string[]): void {
  const extra = extraKeys(job, ['name', 'runs-on', 'timeout-minutes', 'outputs', 'steps']);
  if (extra.length) errors.push(`jobs.route sets ${extra.join(', ')}; it may set only name, runs-on, timeout-minutes, outputs, steps`);
  checkLightRunsOn('route', job, errors);
  checkTimeout('route', job, 1, errors);
  if (!sameMap(job.outputs, { hosted: '${{ steps.route.outputs.hosted }}' })) {
    errors.push('jobs.route.outputs must be exactly {hosted: ${{ steps.route.outputs.hosted }}}');
  }
  const step = Array.isArray(job.steps) && job.steps.length === 1 ? (job.steps[0] as unknown) : undefined;
  if (!isObj(step) || extraKeys(step, ['name', 'id', 'env', 'run']).length || step.id !== 'route'
    || typeof step.run !== 'string' || step.run.trim() !== ROUTE_STEP_RUN || !sameMap(step.env, ROUTE_STEP_ENV)) {
    errors.push(`jobs.route.steps must be exactly one step with id route, env ${JSON.stringify(ROUTE_STEP_ENV)}, run:\n${ROUTE_STEP_RUN}`);
  }
}

function checkStrategy(id: 'static' | 'velo', job: Obj, errors: string[]): void {
  const want = STRATEGY[id] as Obj;
  const got = job.strategy;
  const matrix = isObj(got) ? got.matrix : undefined;
  if (!isObj(got) || extraKeys(got, Object.keys(want)).length || got['fail-fast'] !== false
    || !isObj(matrix) || !sameMap(matrix, want.matrix as Obj)) {
    errors.push(`jobs.${id}.strategy must be exactly ${JSON.stringify(want)}; another matrix skips a share of the gates, and fail-fast cancels the other parts`);
  }
}

/** static and velo: one shape, their own group, matrix and timeout. */
function checkGroupJob(id: 'static' | 'velo', timeout: string, job: Obj, errors: string[]): void {
  const extra = extraKeys(job, ['name', 'needs', 'runs-on', 'strategy', 'timeout-minutes', 'permissions', 'steps']);
  if (extra.length) errors.push(`jobs.${id} sets ${extra.join(', ')}; if/continue-on-error/defaults/env can skip or neutralise the gate`);
  if (job.needs !== 'route') errors.push(`jobs.${id}.needs must be exactly \`route\``);
  if (job['runs-on'] !== STATIC_RUNS_ON) {
    errors.push(`jobs.${id}.runs-on must be exactly ${STATIC_RUNS_ON}; any other label set can queue forever and never go red`);
  }
  checkStrategy(id, job, errors);
  if (job['timeout-minutes'] !== timeout) errors.push(`jobs.${id}.timeout-minutes must be exactly ${timeout}`);
  checkGateSteps(id, job.steps, id, true, errors);
}

const checkStatic = (job: Obj, errors: string[]): void => checkGroupJob('static', STATIC_TIMEOUT, job, errors);
const checkVelo = (job: Obj, errors: string[]): void => checkGroupJob('velo', VELO_TIMEOUT, job, errors);

function checkQuality(job: Obj, errors: string[]): void {
  const extra = extraKeys(job, ['name', 'needs', 'if', 'runs-on', 'timeout-minutes', 'steps']);
  if (extra.length) errors.push(`jobs.${QUALITY_JOB} sets ${extra.join(', ')}; continue-on-error/env/permissions/strategy can turn a red group green`);
  if (job.name !== QUALITY_NAME) errors.push(`jobs.${QUALITY_JOB}.name must be exactly "${QUALITY_NAME}" (the required check)`);
  if (!sameList(job.needs, QUALITY_NEEDS)) errors.push(`jobs.${QUALITY_JOB}.needs must be exactly [${QUALITY_NEEDS.join(', ')}]`);
  if (job.if !== QUALITY_IF) {
    errors.push(`jobs.${QUALITY_JOB}.if must be exactly ${QUALITY_IF}; skipped, the required check counts as passed`);
  }
  checkLightRunsOn(QUALITY_JOB, job, errors);
  checkTimeout(QUALITY_JOB, job, MIN_QUALITY_TIMEOUT, errors);
  const steps = job.steps;
  const step = Array.isArray(steps) && steps.length === 1 ? (steps[0] as unknown) : undefined;
  if (!isObj(step) || extraKeys(step, ['name', 'env', 'run']).length || typeof step.run !== 'string'
    || step.run.trim() !== QUALITY_RUN || !sameMap(step.env, QUALITY_ENV)) {
    errors.push(`jobs.${QUALITY_JOB}.steps must be exactly one step: env ${JSON.stringify(QUALITY_ENV)}, run:\n${QUALITY_RUN}`);
  }
}

/** Checks route, static, velo and quality; `jobs` is ci.yml's parsed `jobs` mapping. */
export function checkGateJobs(jobs: Obj): string[] {
  const errors: string[] = [];
  const checks: Array<[string, (job: Obj, errors: string[]) => void]> = [
    ['route', checkRoute], ['static', checkStatic], ['velo', checkVelo],
    [QUALITY_JOB, checkQuality],
  ];
  for (const [id, check] of checks) {
    const job = jobs[id];
    if (isObj(job)) check(job, errors);
    else errors.push(`ci.yml has no jobs.${id}`);
  }
  return errors;
}
