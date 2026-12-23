/**
 * Mutation counterexamples for workflowRunsCiRule (R-052). Each case edits the
 * REAL .github/workflows/ci.yml, the way someone would, and asserts the rule
 * refuses it. The bypass cases are the ones two blind reviewers got past the
 * first, grep-based version of this gate.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { load } from 'js-yaml';
import { checkWorkflowRunsCi, WORKFLOW_FILES } from '../../../scripts/ci/workflowRunsCiRule';

const REAL = readFileSync('.github/workflows/ci.yml', 'utf8');
const SCRIPTS = (JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }).scripts;
const GATE_LINE = '      - name: CI gate (scripts/ci/run-ci.sh static)\n        run: bun run ci static ${{ matrix.part }}\n';
const VELO_GATE_LINE = '        run: bun run ci velo ${{ matrix.part }}\n';

function check(yamlText: string, scripts: unknown = SCRIPTS): string[] {
  return checkWorkflowRunsCi(load(yamlText), scripts, WORKFLOW_FILES);
}

/** The hosted apt required-install steps' lines before the loop (apt timeouts, the fallback mirror, the .deb cache dir, the mirror rotation), as ci.yml writes them. */
const APT_HEAD = `          echo 'Acquire::Retries "3"; Acquire::http::Timeout "30"; Acquire::https::Timeout "30";' | sudo tee /etc/apt/apt.conf.d/99ci-timeouts >/dev/null\n          echo 'http://archive.ubuntu.com/ubuntu/' | sudo tee -a /etc/apt/apt-mirrors.txt >/dev/null\n          mkdir -p "$HOME/apt-debs/partial"\n          sudo chmod -R a+rwX "$HOME/apt-debs"\n          apt_mirror() { case "$1" in\n`;
/** The rest of the mirror-rotation function after its first line. */
const APT_FN_REST = `            2) printf '%s\\n' http://archive.ubuntu.com/ubuntu/ | sudo tee /etc/apt/apt-mirrors.txt >/dev/null;;\n            3) printf '%s\\n' http://azure.archive.ubuntu.com/ubuntu/ http://archive.ubuntu.com/ubuntu/ | sudo tee /etc/apt/apt-mirrors.txt >/dev/null;;\n            esac; }\n`;
/** The start of the required install loop (3 attempts, each rotating the mirror, bounded and repeating the update), up to the package list. */
const APT_LOOP = `          for i in 1 2 3; do apt_mirror "$i"; sudo timeout 90 apt-get update -q -o Acquire::Retries=3 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 || echo '::warning::apt-get update failed; installing from the cache and existing lists'; { sudo timeout 240 apt-get install -y -q --no-install-recommends -o Acquire::Retries=3 -o Dir::Cache::Archives="$HOME/apt-debs" `;

/** The hosted playwright step's run block as ci.yml writes it (bounded, one retry after waiting for the apt/dpkg locks). */
const PW_RUN = `        run: |
          for i in 1 2; do
            timeout 900 bunx playwright install --with-deps chromium && break
            [ "$i" = 2 ] && exit 1
            echo '::warning::playwright install stalled or failed; waiting for the apt/dpkg locks, then retrying once'
            for w in $(seq 30); do
              ! sudo fuser -s /var/lib/apt/lists/lock && sudo dpkg --configure -a && break
              [ "$w" = 30 ] && { echo '::error::apt/dpkg still locked, or dpkg --configure -a still failing, after 5 minutes; not retrying playwright install'; exit 1; }
              sleep 10
            done
          done`;

function edit(from: string, to: string): string {
  expect(REAL.split(from).length - 1, `fixture anchor must occur once: ${from}`).toBe(1);
  return REAL.replace(from, to);
}

/** Where each job's text starts in ci.yml: `  <id>:` at the jobs' indent. */
const jobStart = (id: string): number => REAL.indexOf(`\n  ${id}:\n`);
/**
 * static, velo, golden-chunks and prod-schema share their hosted setup steps (the last two are not pinned by the
 * gate checks): edit the nth (0 = static's, 1 = velo's), which must be the one occurrence inside that job.
 */
function editNth(from: string, to: string, nth: 0 | 1): string {
  const [lo, hi] = nth === 0 ? [jobStart('static'), jobStart('velo')] : [jobStart('velo'), jobStart('quality')];
  const at: number[] = [];
  for (let i = REAL.indexOf(from); i !== -1; i = REAL.indexOf(from, i + 1)) at.push(i);
  expect(lo, 'static, velo, quality in that order').toBeGreaterThan(0);
  expect(at.filter((i) => i > lo && i < hi), `fixture anchor must occur once in the ${nth === 0 ? 'static' : 'velo'} job: ${from}`).toHaveLength(1);
  const target = at.find((i) => i > lo && i < hi)!;
  return REAL.slice(0, target) + to + REAL.slice(target + from.length);
}

const GATE_STEP = [
  '      - name: CI gate (scripts/ci/run-ci.sh static)',
  '        run: bun run ci static ${{ matrix.part }}',
  '        env:',
  '          CI_READ_TOKEN: ${{ github.token }}',
  '          DATABASE_URL: ${{ secrets.DATABASE_URL }}',
  '          JWT_SECRET: test-secret-for-ci-only',
  '          NODE_ENV: test',
  '          # Velo and production run in SAST; the date tests assert the local',
  '          # day, and a hosted runner is UTC.',
  '          TZ: Africa/Johannesburg',
  '',
].join('\n');
// The install step appears in static and velo; the gate comment makes this static's.
const QUALITY_INSTALL = '      - name: Install dependencies\n        run: bun install --frozen-lockfile --ignore-scripts\n\n      # Chromium for';
// Unique to static: the hosted-setup comment follows its checkout.
const QUALITY_CHECKOUT = '      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n          persist-credentials: false\n\n      # GitHub-hosted only';
const VELO_CHECKOUT = '      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n          persist-credentials: false\n\n      # As in static.';
const GOLDEN_CHECKOUT = '      - uses: actions/checkout@v4\n        with:\n          fetch-depth: 0\n          persist-credentials: false\n\n      # Hosted golden-paths setup';
const JOB_PERMS = '    permissions:\n      contents: read\n      actions: read\n      pull-requests: read\n';
const QUALITY_PERMS = `merged PR and its CI run's jobs (CI_READ_TOKEN below).\n${JOB_PERMS}`;
const GOLDEN_PERMS = `merge check below (as in quality).\n${JOB_PERMS}`;
const Q = '    needs: [route, static, velo]\n';
const VELO_PERMS = `# As in static (the merge check).\n${JOB_PERMS}`;
const QUALITY_HEADER = '  quality:\n    name: Type Check, Lint & Test\n';
const STATIC_NAME = "    name: ${{ matrix.part == '1/1' && 'Static gates' || format('Static gates, part {0}', matrix.part) }}\n";
const STATIC_HEADER = `  static:\n${STATIC_NAME}`;
const VELO_HEADER = "  velo:\n    name: ${{ matrix.part == '1/1' && 'Browser & integration' || format('Browser & integration, part {0}', matrix.part) }}\n";
const AGGREGATE = '          [ "$ROUTE" = "success" ] && [ "$STATIC" = "success" ] && [ "$VELO" = "success" ]\n';
const LIGHT = `\${{ vars.CI_HOSTED == 'off' && fromJSON('["self-hosted","linux","velo"]') || 'ubuntu-24.04' }}`;
const STATIC_RUNS_ON = `\${{ fromJSON(needs.route.outputs.hosted == 'true' && '"ubuntu-24.04"' || '["self-hosted","linux","velo"]') }}`;
const GOLDEN_GROUP = "      group: ${{ vars.CI_HOSTED == 'off' && format('golden-paths-{0}{1}', github.ref, needs.golden-lane.outputs.lane == 'queue' && '-queue' || '') || format('golden-paths-hosted-{0}-{1}', github.run_id, matrix.chunk) }}\n";

describe('the committed workflow', () => {
  it('passes', () => {
    expect(check(REAL)).toEqual([]);
  });

  it('parses `on` as a string key (YAML 1.2), so the trigger checks are real', () => {
    expect(Object.keys(load(REAL) as object)).toContain('on');
  });
});

describe('refuses every way found to keep the job green while skipping gates', () => {
  const cases: Array<[string, string]> = [
    ['if: false on the gate step', edit(GATE_LINE, `${GATE_LINE}        if: false\n`)],
    ['if: false on the static job', edit(STATIC_HEADER, `${STATIC_HEADER}    if: false\n`)],
    ['if: false on the velo job', edit(VELO_HEADER, `${VELO_HEADER}    if: false\n`)],
    ['if: false on the velo gate step', edit(VELO_GATE_LINE, `${VELO_GATE_LINE}        if: false\n`)],
    ['shell override prints instead of running', edit(GATE_LINE, `${GATE_LINE}        shell: cat {0}\n`)],
    ['CI_SKIP_BUILD in the step env drops the build', edit(GATE_STEP, GATE_STEP.replace('TZ: Africa/Johannesburg\n', 'TZ: Africa/Johannesburg\n          CI_SKIP_BUILD: "1"\n'))],
    ['an earlier step rewrites run-ci.sh', edit(QUALITY_INSTALL, QUALITY_INSTALL.replace('--ignore-scripts', '--ignore-scripts && printf "exit 0\\n" > scripts/ci/run-ci.sh'))],
    ['install without --ignore-scripts (root, workspace-member and trusted-dependency lifecycle scripts run and can rewrite run-ci.sh)', edit(QUALITY_INSTALL, QUALITY_INSTALL.replace(' --ignore-scripts', ''))],
    ['an extra step before the gate', edit(QUALITY_INSTALL, `      - run: echo hi\n${QUALITY_INSTALL}`)],
    ['a step after the gate (e.g. one that always reports success)', edit(GATE_STEP, `${GATE_STEP}      - run: exit 0\n`)],
    ['checkout pinned to another ref', edit(QUALITY_CHECKOUT, QUALITY_CHECKOUT.replace('fetch-depth: 0\n', 'ref: master\n'))],
    ['checkout swapped for another action', edit(QUALITY_CHECKOUT, QUALITY_CHECKOUT.replace('actions/checkout', 'someone/checkout'))],
    ['pull_request trigger removed', edit('  pull_request:\n    branches: [master]\n', '')],
    ['paths-ignore on pull_request', edit('  pull_request:\n    branches: [master]\n', '  pull_request:\n    branches: [master]\n    paths-ignore: ["**"]\n')],
    ['pull_request retargeted away from master', edit('  pull_request:\n    branches: [master]\n', '  pull_request:\n    branches: [release]\n')],
    ['quoted "continue-on-error" on the step', edit(GATE_LINE, `${GATE_LINE}        "continue-on-error": true\n`)],
    ['continue-on-error on the static job', edit(STATIC_HEADER, `${STATIC_HEADER}    continue-on-error: true\n`)],
    ['continue-on-error on the velo job', edit(VELO_HEADER, `${VELO_HEADER}    continue-on-error: true\n`)],
    ['flow-style step with continue-on-error', edit(GATE_STEP, "      - { name: CI gate, run: 'bun run ci static ${{ matrix.part }}', continue-on-error: true }\n")],
    ['gate replaced by one hand-picked gate', edit(GATE_LINE, '      - run: bun run test:unit\n')],
    ['gate neutralised with || true', edit(GATE_LINE, '      - run: bun run ci static ${{ matrix.part }} || true\n')],
    ['the velo job running the static group (browser-tests and integration never run)', edit(VELO_GATE_LINE, '        run: bun run ci static ${{ matrix.part }}\n')],
    ['the static job running the velo group', edit(GATE_LINE, '      - run: bun run ci velo ${{ matrix.part }}\n')],
    ['an unknown group (run-ci.sh exits 2, but the shape is refused first)', edit(VELO_GATE_LINE, '        run: bun run ci none ${{ matrix.part }}\n')],
    // Top-level only: the jobs' own permissions blocks are indented.
    ['workflow-level env', edit('\npermissions:\n', '\nenv:\n  CI_SKIP_BUILD: "1"\n\npermissions:\n')],
    ['workflow-level defaults.run.shell', edit('\npermissions:\n', '\ndefaults:\n  run:\n    shell: cat {0}\n\npermissions:\n')],
    ['job-level env', edit(STATIC_HEADER, `${STATIC_HEADER}    env:\n      SKIP_CI: "1"\n`)],
  ];

  it.each(cases)('%s', (_label, mutated) => {
    expect(check(mutated).length).toBeGreaterThan(0);
  });

  it('the real step parked in a decoy job while quality runs one gate', () => {
    const mutated = edit(GATE_LINE, '      - run: bun run test:unit\n') + [
      '  decoy:',
      '    if: false',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: bun run ci',
      '',
    ].join('\n');
    expect(check(mutated).length).toBeGreaterThan(0);
  });

  it('package.json `ci` turned into a no-op', () => {
    expect(check(REAL, { ...SCRIPTS, ci: 'true' }).length).toBeGreaterThan(0);
    expect(checkWorkflowRunsCi(load(REAL), undefined, WORKFLOW_FILES).length).toBeGreaterThan(0);
  });

  it.each(['preci', 'postci', 'pretype-check', 'postlint', 'pretest:unit', 'prebuild', 'precheck:routes', 'postinstall', 'preinstall'])(
    'a %s script: bun runs pre/post hooks around every bun run inside the gate, so it could defuse later gates',
    (hook) => {
      expect(check(REAL, { ...SCRIPTS, [hook]: "printf 'exit 0' > scripts/ci/run-ci.sh" }).length).toBeGreaterThan(0);
    },
  );

  it("branches: [master, '!master'], which GitHub reads as excluding master", () => {
    expect(check(edit('  pull_request:\n    branches: [master]\n', "  pull_request:\n    branches: [master, '!master']\n")).length).toBeGreaterThan(0);
    expect(check(edit('  push:\n    branches: [master]\n', "  push:\n    branches: [master, '!master']\n")).length).toBeGreaterThan(0);
  });

  it.each([
    ['a timeout too short to finish', 'timeout-minutes: 1'],
    ['a timeout given as a string', "timeout-minutes: '90'"],
    ['the old plain 90 (a hung hosted part holds the run 90 min)', 'timeout-minutes: 90'],
    ['a hosted part cap under its integration shard limit', "timeout-minutes: ${{ needs.route.outputs.hosted == 'true' && 20 || 90 }}"],
    ['the branches swapped', "timeout-minutes: ${{ needs.route.outputs.hosted == 'true' && 90 || 45 }}"],
    ['no timeout (key removed)', null],
  ])('velo with %s: the check ends cancelled, never red', (_label, line) => {
    // Anchored on the velo job's own comment: golden-paths has a timeout-minutes too.
    const from = "~75, so 90.\n    timeout-minutes: ${{ needs.route.outputs.hosted == 'true' && 45 || 90 }}\n";
    expect(check(edit(from, line === null ? '~75, so 90.\n' : `~75, so 90.\n    ${line}\n`)).length).toBeGreaterThan(0);
  });

  const GOLDEN_TIMEOUT = "    timeout-minutes: ${{ vars.CI_HOSTED == 'off' && 90 || 35 }}\n    # Velo (CI_HOSTED=off): each runner owns";
  it.each([
    ['the old 60-minute cap for the whole suite on velo', "timeout-minutes: ${{ vars.CI_HOSTED == 'off' && 60 || 35 }}"],
    ['a hosted chunk cap under the floor', "timeout-minutes: ${{ vars.CI_HOSTED == 'off' && 90 || 20 }}"],
    ['a plain integer (velo and hosted share one cap)', 'timeout-minutes: 90'],
    ['the branches swapped', "timeout-minutes: ${{ vars.CI_HOSTED == 'off' && 35 || 90 }}"],
    ['no timeout at all (key removed)', null],
  ])('golden-chunks with %s: every run is cut short and ends cancelled', (_label, line) => {
    const to = line === null ? '    # Velo (CI_HOSTED=off): each runner owns' : `    ${line}\n    # Velo (CI_HOSTED=off): each runner owns`;
    expect(check(edit(GOLDEN_TIMEOUT, to)).length).toBeGreaterThan(0);
  });

  it.each([
    ['fail-fast on (one red chunk cancels the others)', 'fail-fast: false\n      matrix:\n        chunk:', 'fail-fast: true\n      matrix:\n        chunk:'],
    ['fewer chunks (specs dropped)', "'[1,2,3,4,5,6]'", "'[1,2,3,4,5]'"],
    ['velo matrix with a second entry', "'[0]'", "'[0,1]'"],
    ['an extra matrix axis', 'matrix:\n        chunk:', 'matrix:\n        os: [x]\n        chunk:'],
    ['continue-on-error on the chunks', '    strategy:\n      # One red chunk', '    continue-on-error: true\n    strategy:\n      # One red chunk'],
  ])('golden-chunks matrix: %s', (_label, from, to) => {
    expect(check(edit(from, to)).length).toBeGreaterThan(0);
  });

  const GOLDEN_AGG = '    needs: golden-chunks\n    if: ${{ always() }}\n';
  it.each([
    ['aggregate skipped when a chunk fails (if: success())', GOLDEN_AGG, '    needs: golden-chunks\n    if: ${{ success() }}\n'],
    ['aggregate if removed', GOLDEN_AGG, '    needs: golden-chunks\n'],
    ['aggregate not waiting for the chunks', GOLDEN_AGG, '    needs: golden-lane\n    if: ${{ always() }}\n'],
    ['aggregate passing on a red chunk', '[ "$CHUNKS" = "success" ]\n', '[ "$CHUNKS" = "success" ] || true\n'],
    ['aggregate accepting skipped', '[ "$CHUNKS" = "success" ]\n', '[ "$CHUNKS" = "success" ] || [ "$CHUNKS" = "skipped" ]\n'],
    ['aggregate reading another result', 'CHUNKS: ${{ needs.golden-chunks.result }}', 'CHUNKS: ${{ needs.golden-lane.result }}'],
    ['aggregate with continue-on-error', '    name: Golden Paths E2E (blocking)\n', '    name: Golden Paths E2E (blocking)\n    continue-on-error: true\n'],
  ])('%s', (_label, from, to) => {
    expect(check(edit(from, to)).length).toBeGreaterThan(0);
  });

  it.each([
    ['a concurrency group shared by every ref', '  group: ci-fixed\n  cancel-in-progress: true\n'],
    ['cancel-in-progress switched off', '  group: ci-${{ github.ref }}\n  cancel-in-progress: false\n'],
    ['an extra concurrency key', '  group: ci-${{ github.ref }}\n  cancel-in-progress: true\n  queue: max\n'],
  ])('%s', (_label, body) => {
    expect(check(edit('  group: ci-${{ github.ref }}\n  cancel-in-progress: true\n', body)).length).toBeGreaterThan(0);
  });

  it('concurrency removed from the workflow', () => {
    expect(check(edit('concurrency:\n  group: ci-${{ github.ref }}\n  cancel-in-progress: true\n', '')).length).toBeGreaterThan(0);
  });

  it('a second workflow file (concurrency groups are repo-wide, so it can take ci- and cancel quality)', () => {
    expect(checkWorkflowRunsCi(load(REAL), SCRIPTS, ['ci.yml', 'evil.yml']).length).toBeGreaterThan(0);
    expect(checkWorkflowRunsCi(load(REAL), SCRIPTS, []).length).toBeGreaterThan(0);
  });

  it("golden-paths moved into the workflow's own ci- group (deadlock cancels the run)", () => {
    expect(check(edit(GOLDEN_GROUP, '      group: ci-${{ github.ref }}\n')).length).toBeGreaterThan(0);
    expect(check(edit(GOLDEN_GROUP, '      group: ci-golden\n')).length).toBeGreaterThan(0);
  });

  it("golden-paths without the -queue lane (an ordinary run cancels the queue's pending run, #938)", () => {
    expect(check(edit(GOLDEN_GROUP, '      group: golden-paths-${{ github.ref }}\n')).length).toBeGreaterThan(0);
  });

  it('golden-chunks hosted runs on a group shared across runs (they would queue behind each other)', () => {
    expect(check(edit(GOLDEN_GROUP, GOLDEN_GROUP.replace('github.run_id', 'github.ref'))).length).toBeGreaterThan(0);
  });

  it('golden-chunks hosted chunks sharing one group per run (a group holds one running and one pending job: the rest are cancelled)', () => {
    expect(check(edit(GOLDEN_GROUP, GOLDEN_GROUP.replace("'golden-paths-hosted-{0}-{1}', github.run_id, matrix.chunk", "'golden-paths-hosted-{0}', github.run_id"))).length).toBeGreaterThan(0);
  });

  it.each([
    ['velo only (the hosted lane is gone)', '[self-hosted, linux, velo]'],
    ['a label no runner has', 'ubuntu-latest-xl'],
    ['hosted only (CI_HOSTED=off no longer reaches velo)', 'ubuntu-24.04'],
  ])('golden-chunks and golden-paths runs-on %s', (_label, runsOn) => {
    const chunks = `    runs-on: ${LIGHT}\n    strategy:\n`;
    expect(check(edit(chunks, `    runs-on: ${runsOn}\n    strategy:\n`)).length).toBeGreaterThan(0);
    const agg = `    if: \${{ always() }}\n    runs-on: ${LIGHT}\n    timeout-minutes: 5\n    steps:\n      - name: Every golden`;
    expect(check(edit(agg, agg.replace(LIGHT, runsOn))).length).toBeGreaterThan(0);
  });

  it('golden-lane taking a concurrency group (the ci- one would cancel quality)', () => {
    expect(check(edit('    name: Golden Paths lane\n', '    name: Golden Paths lane\n    concurrency:\n      group: ci-${{ github.ref }}\n')).length).toBeGreaterThan(0);
  });

  it('golden-chunks concurrency removed or set to cancel', () => {
    expect(check(edit(`    concurrency:\n${GOLDEN_GROUP}      cancel-in-progress: false\n`, '')).length).toBeGreaterThan(0);
    expect(check(edit('      cancel-in-progress: false\n', '      cancel-in-progress: true\n')).length).toBeGreaterThan(0);
  });

  it.each([
    ['the old fixed group, which serialises every ref onto one slot', 'golden-paths-dev-demo'],
    ['a per-sha group, which a fallback push would not share with PR runs', 'golden-paths-${{ github.sha }}'],
    ['a per-runner group, which queues a job on a busy runner instead of an idle one', 'golden-paths-${{ runner.name }}'],
  ])('golden-chunks group set to %s', (_label, group) => {
    expect(check(edit(GOLDEN_GROUP, `      group: ${group}\n`)).length).toBeGreaterThan(0);
  });

  it('golden-chunks concurrency given an extra key', () => {
    expect(check(edit(`${GOLDEN_GROUP}      cancel-in-progress: false\n`, `${GOLDEN_GROUP}      cancel-in-progress: false\n      queue: max\n`)).length).toBeGreaterThan(0);
  });

  it('actions: write on the workflow token (any job could then cancel the run)', () => {
    expect(check(edit('permissions:\n  contents: read\n', 'permissions:\n  contents: read\n  actions: write\n')).length).toBeGreaterThan(0);
    expect(check(edit('permissions:\n  contents: read\n', 'permissions: write-all\n')).length).toBeGreaterThan(0);
    expect(check(edit('permissions:\n  contents: read\n', '')).length).toBeGreaterThan(0);
  });

  it.each([
    ['golden-chunks', GOLDEN_PERMS],
    ['static', QUALITY_PERMS],
    ['velo', VELO_PERMS],
  ])('%s widening its own token', (_job, from) => {
    expect(check(edit(from, from.replace('actions: read', 'actions: write'))).length).toBeGreaterThan(0);
    expect(check(edit(from, from.replace('      pull-requests: read\n', '      pull-requests: read\n      checks: write\n'))).length).toBeGreaterThan(0);
    expect(check(edit(from, from.replace(JOB_PERMS, '    permissions: write-all\n'))).length).toBeGreaterThan(0);
  });

  it('checkout given any input but fetch-depth: 0 and persist-credentials: false', () => {
    expect(check(edit(QUALITY_CHECKOUT, QUALITY_CHECKOUT.replace('fetch-depth: 0\n', 'fetch-depth: 0\n          ref: master\n'))).length).toBeGreaterThan(0);
    expect(check(edit(QUALITY_CHECKOUT, QUALITY_CHECKOUT.replace('fetch-depth: 0\n', 'fetch-depth: 1\n'))).length).toBeGreaterThan(0);
  });

  it.each([
    ['static', QUALITY_CHECKOUT],
    ['velo', VELO_CHECKOUT],
    ['golden-chunks', GOLDEN_CHECKOUT],
  ])('%s leaving its read token in .git/config (persist-credentials dropped or true)', (_job, from) => {
    expect(check(edit(from, from.replace('          persist-credentials: false\n', ''))).length).toBeGreaterThan(0);
    expect(check(edit(from, from.replace('persist-credentials: false', 'persist-credentials: true'))).length).toBeGreaterThan(0);
    expect(check(edit(from, from.replace('persist-credentials: false', "persist-credentials: 'false'"))).length).toBeGreaterThan(0);
  });

  it('CI_READ_TOKEN set to anything but the job token (the merge check trusts the API it reaches)', () => {
    expect(check(edit(GATE_STEP, GATE_STEP.replace('${{ github.token }}', '${{ secrets.OTHER }}'))).length).toBeGreaterThan(0);
  });

  it('a fourth job in ci.yml', () => {
    expect(check(`${REAL}  sidecar:\n    runs-on: [self-hosted, linux, velo]\n    concurrency:\n      group: ci-\${{ github.ref }}\n    steps:\n      - run: echo hi\n`).length).toBeGreaterThan(0);
  });

  it('runs-on a label no runner has, so the job queues forever and never goes red', () => {
    expect(check(edit(`${VELO_HEADER}    needs: route\n    runs-on: ${STATIC_RUNS_ON}\n`, `${VELO_HEADER}    needs: route\n    runs-on: [nonexistent-label]\n`)).length).toBeGreaterThan(0);
    expect(check(edit(`${STATIC_HEADER}    needs: route\n    runs-on: ${STATIC_RUNS_ON}\n`, `${STATIC_HEADER}    needs: route\n    runs-on: [nonexistent-label]\n`)).length).toBeGreaterThan(0);
    expect(check(edit(`  route:\n    name: CI route\n    runs-on: ${LIGHT}\n`, '  route:\n    name: CI route\n    runs-on: [nonexistent-label]\n')).length).toBeGreaterThan(0);
    expect(check(edit(`${Q}    if: \${{ always() }}\n    runs-on: ${LIGHT}\n`, `${Q}    if: \${{ always() }}\n    runs-on: [nonexistent-label]\n`)).length).toBeGreaterThan(0);
  });

  it('the quality job removed or renamed', () => {
    expect(check(edit('  quality:\n', '  checks:\n')).length).toBeGreaterThan(0);
    expect(check(edit(QUALITY_HEADER, '  quality:\n    name: Type Check and Lint\n')).length).toBeGreaterThan(0);
  });
});

describe('the required check passes only when both gate groups passed', () => {
  const cases: Array<[string, string]> = [
    ['aggregator skipped when a group fails (if: success())', edit(Q + "    if: ${{ always() }}\n", Q + '    if: ${{ success() }}\n')],
    ['aggregator without if (skipped, which counts as passing)', edit(Q + "    if: ${{ always() }}\n", Q)],
    ['aggregator if: !cancelled() (a cancelled run skips the required check)', edit(Q + "    if: ${{ always() }}\n", Q + '    if: ${{ !cancelled() }}\n')],
    ['aggregator stops waiting for velo', edit('    needs: [route, static, velo]\n', '    needs: [route, static]\n')],
    ['aggregator ignores the velo result', edit(AGGREGATE, AGGREGATE.replace(' && [ "$VELO" = "success" ]', ''))],
    ['aggregator accepts any static result', edit(AGGREGATE, AGGREGATE.replace(' && [ "$STATIC" = "success" ]', ''))],
    ['the velo fallback back in the aggregator (it queues forever once velo is paused)', edit('    needs: [route, static, velo]\n', '    needs: [route, static, static-fallback, velo]\n')],
    ['aggregator accepts skipped', edit(AGGREGATE, AGGREGATE.replace('[ "$STATIC" = "success" ]', '[ "$STATIC" != "failure" ]'))],
    ['static apt step installs something else', edit('ghostscript qpdf; } && break;', 'ghostscript qpdf; } && printf "exit 0\\n" > scripts/ci/run-ci.sh && break;')],
    ['velo apt step installs something else', edit(' poppler-utils qpdf; } && break;', ' poppler-utils qpdf; } && printf "exit 0\\n" > scripts/ci/run-ci.sh && break;')],
    ['velo browser step rewriting what the gate runs', edit(PW_RUN + '\n\n      - name: CI gate (scripts/ci/run-ci.sh velo)', '        run: bunx playwright install --with-deps chromium && true\n\n      - name: CI gate (scripts/ci/run-ci.sh velo)')],
    ['aggregator neutralised with || true', edit(AGGREGATE, AGGREGATE.replace('\n', ' || true\n'))],
    ['aggregator reads a result that is not the job\'s', edit('          VELO: ${{ needs.velo.result }}\n', "          VELO: success\n")],
    ['continue-on-error on the aggregator', edit(QUALITY_HEADER, `${QUALITY_HEADER}    continue-on-error: true\n`)],
    ['a second aggregator step that always passes', edit(AGGREGATE, `${AGGREGATE}      - run: exit 0\n`)],
    ['static timeout no longer pinned', edit("    timeout-minutes: ${{ needs.route.outputs.hosted == 'true' && 40 || 75 }}\n", '    timeout-minutes: 1\n')],
    ['static hosted part cut at 20 (a slow runner took 22 min of unit tests)', edit("hosted == 'true' && 40 || 75 }}", "hosted == 'true' && 20 || 75 }}")],
    ['static no longer needs route (its runs-on reads route\'s output)', edit(`${STATIC_HEADER}    needs: route\n`, STATIC_HEADER)],
    ['velo no longer needs route', edit(`${VELO_HEADER}    needs: route\n`, VELO_HEADER)],
    ['velo apt step running on velo too', edit("      - if: ${{ runner.environment == 'github-hosted' }}\n        run: |\n" + APT_HEAD + APT_FN_REST + APT_LOOP + 'postgresql-16', '      - run: |\n' + APT_HEAD + APT_FN_REST + APT_LOOP + 'postgresql-16')],
    ['velo without its browser install (browser-tests cannot launch Chromium)', edit("      # As in static: Chromium for browser-tests.\n      - if: ${{ runner.environment == 'github-hosted' }}\n" + PW_RUN + '\n', '')],
    ['a hosted setup step that runs on velo too (static)', editNth("      - if: ${{ runner.environment == 'github-hosted' }}\n        uses: actions/setup-node@v6\n", '      - uses: actions/setup-node@v6\n', 0)],
    ['a hosted setup step that runs on velo too (velo)', editNth("      - if: ${{ runner.environment == 'github-hosted' }}\n        uses: actions/setup-node@v6\n", '      - uses: actions/setup-node@v6\n', 1)],
    ['setup-bun unpinned to a moving tag (static)', editNth('oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6', 'oven-sh/setup-bun@v2', 0)],
    ['setup-bun unpinned to a moving tag (velo)', editNth('oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6', 'oven-sh/setup-bun@v2', 1)],
    ['another bun version on hosted (static)', editNth('          bun-version: 1.3.9\n', '          bun-version: latest\n', 0)],
    ['another bun version on hosted (velo)', editNth('          bun-version: 1.3.9\n', '          bun-version: latest\n', 1)],
    ['node_modules restored from the cache (static)', editNth('          path: ~/.bun/install/cache\n', '          path: node_modules\n', 0)],
    ['apt .deb cache path pointed at the checkout (static)', editNth('          path: ~/apt-debs/*.deb\n', '          path: scripts\n', 0)],
    ['apt .deb cache path pointed at the checkout (velo)', editNth('          path: ~/apt-debs/*.deb\n', '          path: scripts\n', 1)],
    ['postgres moved into the best-effort LibreOffice install', edit(' libreoffice-calc-nogui; } && exit 0;', ' libreoffice-calc-nogui postgresql-16; } && exit 0;')],
    ['the velo required apt install made best-effort (exit 0 on the last attempt)', editNth('[ "$i" = 3 ] && exit 1;', '[ "$i" = 3 ] && exit 0;', 1)],
    ['the static required apt install made best-effort (exit 0 on the last attempt)', editNth('[ "$i" = 3 ] && exit 1;', '[ "$i" = 3 ] && exit 0;', 0)],
    ['continue-on-error on the velo required apt install', edit("      - if: ${{ runner.environment == 'github-hosted' }}\n        run: |\n" + APT_HEAD + APT_FN_REST + APT_LOOP + 'postgresql-16 postgresql-16-pgvector poppler-utils', "      - if: ${{ runner.environment == 'github-hosted' }}\n        continue-on-error: true\n        run: |\n" + APT_HEAD + APT_FN_REST + APT_LOOP + 'postgresql-16 postgresql-16-pgvector poppler-utils')],
    ['continue-on-error on the best-effort LibreOffice install (must stay a plain run step)', edit("      - if: ${{ runner.environment == 'github-hosted' }}\n        run: |\n          apt_mirror() { case", "      - if: ${{ runner.environment == 'github-hosted' }}\n        continue-on-error: true\n        run: |\n          apt_mirror() { case")],
    ['the LibreOffice step rewriting the gate after its failure', edit('          rm -f "$HOME"/apt-debs/*.deb\n', '          rm -f "$HOME"/apt-debs/*.deb; printf "exit 0\\n" > scripts/ci/run-ci.sh\n')],
    ['a retry that keeps the stalled mirror (rotation dropped from the velo loop)', edit(APT_LOOP.trimStart() + 'postgresql-16 postgresql-16-pgvector poppler-utils', APT_LOOP.trimStart().replace('apt_mirror "$i"; ', '') + 'postgresql-16 postgresql-16-pgvector poppler-utils')],
    ['apt week step also rewriting the gate (static)', editNth('        run: echo "week=$(date -u +%G-%V)" >> "$GITHUB_OUTPUT"\n', '        run: echo "week=$(date -u +%G-%V)" >> "$GITHUB_OUTPUT"; printf "exit 0\\n" > scripts/ci/run-ci.sh\n', 0)],
    ['apt week step also rewriting the gate (velo)', editNth('        run: echo "week=$(date -u +%G-%V)" >> "$GITHUB_OUTPUT"\n', '        run: echo "week=$(date -u +%G-%V)" >> "$GITHUB_OUTPUT"; printf "exit 0\\n" > scripts/ci/run-ci.sh\n', 1)],
    ['apt cache step running on velo too (velo)', (() => {
      const from = "      - if: ${{ runner.environment == 'github-hosted' }}\n        uses: actions/cache@v4\n        with:\n          path: ~/apt-debs/*.deb\n";
      const parts = REAL.split(from);
      expect(parts.length - 1, 'static and velo only (golden-chunks has an extra condition)').toBe(2);
      return parts[0] + from + parts[1] + '      - uses: actions/cache@v4\n        with:\n          path: ~/apt-debs/*.deb\n' + parts[2];
    })()],
    ['node_modules restored from the cache (velo)', editNth('          path: ~/.bun/install/cache\n', '          path: node_modules\n', 1)],
    ['route output widened to another key', edit('      hosted: ${{ steps.route.outputs.hosted }}\n', '      hosted: ${{ steps.route.outputs.hosted }}\n      labels: x\n')],
    ['route step swaps the runner\'s bun before static runs on velo', edit('          if [ "$CI_HOSTED" = "off" ]; then\n', '          cp /bin/true "$HOME/.bun/bin/bun"\n          if [ "$CI_HOSTED" = "off" ]; then\n')],
    ['route step dropped (output never set)', edit('      - name: Hosted or velo?\n', '      - name: Hosted or velo?\n        if: false\n')],
    ['a decoy job named like the required check (newest run wins in the queue)', edit('    name: Golden Paths lane\n', '    name: Type Check, Lint & Test\n')],
    ['static renamed to the required check', edit(STATIC_NAME, '    name: Type Check, Lint & Test\n')],
    ['golden-paths renamed (its required check never reports)', edit('    name: Golden Paths E2E (blocking)\n', '    name: Golden Paths E2E\n')],
    ['a decoy whose name renders as the required check through an expression', edit('    name: Golden Paths lane\n', "    name: \"Type Check, Lint ${{ '&' }} Test\"\n")],
    ['the apt step running on velo too', edit("      - if: ${{ runner.environment == 'github-hosted' }}\n        run: |\n" + APT_HEAD + APT_FN_REST + APT_LOOP + 'ghostscript', '      - run: |\n' + APT_HEAD + APT_FN_REST + APT_LOOP + 'ghostscript')],
    ['the browser step rewriting what the gate runs', edit(PW_RUN + '\n\n      # The gate list', '        run: bunx playwright install --with-deps chromium && printf "exit 0\\n" > scripts/ci/run-ci.sh\n\n      # The gate list')],
    ['TZ set to dodge the local-day tests', edit('          # day, and a hosted runner is UTC.\n          TZ: Africa/Johannesburg\n', '          # day, and a hosted runner is UTC.\n          TZ: UTC\n')],
    ['route taking a concurrency group', edit('    name: CI route\n', '    name: CI route\n    concurrency:\n      group: ci-${{ github.ref }}\n')],
  ];

  it.each(cases)('refuses: %s', (_label, mutated) => {
    expect(check(mutated).length).toBeGreaterThan(0);
  });
});

describe('the advisory prod-schema job is the one exception, and only for that id, name and shape', () => {
  const ADV_HEADER = '  prod-schema:\n    name: Migrations on prod schema (advisory)\n';
  const ADV_COE = '    timeout-minutes: 15\n    continue-on-error: true\n';
  const ADV_FETCH = '        with:\n          repository: Heinvv10/isaflow-prod-schema\n          ssh-key: ${{ secrets.PROD_SCHEMA_READ_KEY }}\n          persist-credentials: false\n          path: .ci-prod-schema\n';
  const ADV_RUN = '        run: PROD_BASELINE_DIR="$GITHUB_WORKSPACE/.ci-prod-schema" bash scripts/ci/prod-baseline/phase-a.sh\n';
  const ADV_BUN_CACHE = "          path: ~/.bun/install/cache\n          key: bun-${{ runner.os }}-${{ hashFiles('bun.lock') }}\n          restore-keys: bun-${{ runner.os }}-\n      - if: steps.key.outputs.have_key == 'true'\n        id: aptweek\n";

  it('is advisory and the required checks do not wait for it', () => {
    const jobs = (load(REAL) as { jobs: Record<string, Record<string, unknown>> }).jobs;
    expect(jobs['prod-schema']!['continue-on-error']).toBe(true);
    for (const [id, job] of Object.entries(jobs)) {
      expect([job.needs].flat(), `${id} must not need prod-schema`).not.toContain('prod-schema');
    }
  });

  it.each([
    ['the same job under another id', edit(ADV_HEADER, ADV_HEADER.replace('prod-schema:', 'prod-schema-2:'))],
    ['continue-on-error on another job (golden-lane)', edit('    name: Golden Paths lane\n', '    name: Golden Paths lane\n    continue-on-error: true\n')],
    ['a second advisory job', `${REAL}  sidecar:\n    name: Another advisory\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n    continue-on-error: true\n    steps:\n      - run: echo hi\n`],
    ['continue-on-error removed (a red result would fail the run)', edit(ADV_COE, '    timeout-minutes: 15\n')],
    ['continue-on-error false', edit(ADV_COE, '    timeout-minutes: 15\n    continue-on-error: false\n')],
    ['continue-on-error as an expression', edit(ADV_COE, "    timeout-minutes: 15\n    continue-on-error: ${{ github.event_name == 'push' }}\n")],
    ['renamed to the required check', edit(ADV_HEADER, '  prod-schema:\n    name: Type Check, Lint & Test\n')],
    ['renamed', edit(ADV_HEADER, '  prod-schema:\n    name: Migrations on prod schema\n')],
    ['run on velo (the deploy key and the dump on a persistent runner)', edit(`${ADV_HEADER}    runs-on: ubuntu-24.04\n`, `${ADV_HEADER}    runs-on: [self-hosted, linux, velo]\n`)],
    ['run where CI_HOSTED says', edit(`${ADV_HEADER}    runs-on: ubuntu-24.04\n`, `${ADV_HEADER}    runs-on: ${LIGHT}\n`)],
    ['given its own permissions, even read-only ones', edit(ADV_COE, `${ADV_COE}    permissions:\n      contents: read\n`)],
    ['given needs (it would wait on, or be skipped with, another job)', edit(ADV_COE, `${ADV_COE}    needs: route\n`)],
    ['given a job-level env', edit(ADV_COE, `${ADV_COE}    env:\n      KEY: \${{ secrets.PROD_SCHEMA_READ_KEY }}\n`)],
    ['taking the ci- concurrency group', edit(ADV_COE, `${ADV_COE}    concurrency:\n      group: ci-\${{ github.ref }}\n`)],
    ['a timeout over the cap', edit(ADV_COE, '    timeout-minutes: 90\n    continue-on-error: true\n')],
    ['the dump uploaded as an artifact', edit(ADV_RUN, `${ADV_RUN}      - uses: actions/upload-artifact@v4\n        with:\n          name: dump\n          path: .ci-prod-schema\n`)],
    ['the dump cached', edit(ADV_BUN_CACHE, ADV_BUN_CACHE.replace('path: ~/.bun/install/cache', 'path: .ci-prod-schema'))],
    ['the bun cache widened to the checkout', edit(ADV_BUN_CACHE, ADV_BUN_CACHE.replace('path: ~/.bun/install/cache', 'path: |\n            ~/.bun/install/cache\n            .ci-prod-schema'))],
    ['the private checkout leaving the deploy key in .git/config', edit(ADV_FETCH, ADV_FETCH.replace('persist-credentials: false', 'persist-credentials: true'))],
    ['the private checkout without persist-credentials', edit(ADV_FETCH, ADV_FETCH.replace('          persist-credentials: false\n', ''))],
    ['the private checkout pointed at another repo (the run would test some other schema)', edit(ADV_FETCH, ADV_FETCH.replace('Heinvv10/isaflow-prod-schema', 'Heinvv10/other'))],
    ['a third-party action', edit(ADV_RUN, `${ADV_RUN}      - uses: someone/print-files@v1\n`)],
    ['setup-bun unpinned', edit("        uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2.2.0\n        with:\n          bun-version: 1.3.9\n      - if: steps.key", "        uses: oven-sh/setup-bun@v2\n        with:\n          bun-version: 1.3.9\n      - if: steps.key")],
  ])('refuses: %s', (_label, mutated) => {
    expect(check(mutated).length).toBeGreaterThan(0);
  });

  it.each([
    ['quality', '    needs: [route, static, velo]\n', '    needs: [route, static, velo, prod-schema]\n'],
    ['golden-paths', '    needs: golden-chunks\n    if: ${{ always() }}\n', '    needs: [golden-chunks, prod-schema]\n    if: ${{ always() }}\n'],
  ])('refuses the advisory job in the needs of the required %s', (_job, from, to) => {
    expect(check(edit(from, to)).length).toBeGreaterThan(0);
  });
});
