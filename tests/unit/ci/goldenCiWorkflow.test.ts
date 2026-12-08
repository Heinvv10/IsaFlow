// TEXT GUARDS: these assert on ci.yml's source, not on what the job does when it runs. The free-port helper's
// real-listener behaviour and orphan cleanup are covered by goldenFreePort.test.ts and goldenKillSlotOrphans.test.ts.
// The golden-paths job in ci.yml maps a runner to a slot with a shell `case`; slotConfig.ts owns the slot numbers. Nothing
// else ties them together, so a copy-pasted runner arm that reuses a slot (two runners on one company, the thing slots
// exist to prevent) or a slot with no runner would pass every other test.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { GOLDEN_SLOTS } from '../../../scripts/ci/golden/slotConfig';

const CI = readFileSync(path.resolve(__dirname, '../../../.github/workflows/ci.yml'), 'utf8');

/** The `runner) slot=n ;;` arms of the case on $RUNNER_NAME. */
function runnerSlotArms(workflow: string): Array<{ runner: string; slot: number }> {
  const body = /case "\$RUNNER_NAME" in([\s\S]*?)\n\s*esac/.exec(workflow)?.[1];
  if (body === undefined) throw new Error('ci.yml has no `case "$RUNNER_NAME" in` block');
  return [...body.matchAll(/^\s*([A-Za-z0-9_.-]+)\)\s*slot=(\d+)\s*;;/gm)].map((m) => ({ runner: m[1]!, slot: Number(m[2]) }));
}

describe('ci.yml dev-server port and process clean-up', () => {
  const step = CI.slice(CI.indexOf('slot_lo=$((3300'));

  it('cleans and picks a verified free port within the slot window before boot', () => {
    const at = (needle: string): number => step.indexOf(needle);
    expect(step).toContain('slot_lo=$((3300 + (slot - 1) * 166))');
    expect(step).toContain('slot_hi=$((slot_lo + 165))');
    expect(at('killSlotOrphans.ts "$slot_lo" "$slot_hi"')).toBeGreaterThan(-1);
    expect(at('golden-free-port.ts "$slot_lo" "$slot_hi"')).toBeGreaterThan(at('killSlotOrphans.ts'));
    expect(at('golden-free-port.ts "$slot_lo" "$slot_hi"')).toBeLessThan(at('setsid bunx next dev'));
  });

  it('starts a process group and stops that exact group on exit', () => {
    expect(step).toContain('setsid bunx next dev');
    expect(step).toContain("trap 'kill -- -$DEVPID 2>/dev/null || true;");
  });

  it('seeds the hosted Demo company before the suite runs (a hosted run without it tests empty books)', () => {
    const at = (needle: string): number => step.indexOf(needle);
    expect(at('bun scripts/ci/golden-hosted/seed-demo-app.ts')).toBeGreaterThan(at('boot_dev\n'));
    expect(at('bun scripts/ci/golden-hosted/seed-demo-app.ts')).toBeLessThan(at('bun run test:e2e:golden'));
  });

  it('gives the slot login only to the velo test command, never to the hosted one', () => {
    expect(step).toMatch(/\( export GOLDEN_SLOT_NUMBER GOLDEN_COMPANY_ID GOLDEN_USER_EMAIL GOLDEN_USER_PASSWORD; BASE_URL="http:\/\/localhost:\$GOLDEN_PORT" bun run test:e2e:golden \) \|\| rc=\$\?/);
    expect(step).toMatch(/if \[ "\$HOSTED" = true \]; then\n\s+for piece in[^\n]*\n[^\n]*\n\s+stop_dev; boot_dev\n\s+BASE_URL="http:\/\/localhost:\$GOLDEN_PORT" bun scripts\/ci\/golden-hosted\/run-chunk\.ts "\$GOLDEN_CHUNK" 6 "\$piece" "\$PIECES" \|\| rc=\$\?\n\s+done\n\s+else/);
  });

  it('restarts the dev server before every piece of a hosted chunk, and keeps its logs for the report', () => {
    expect(step).toMatch(/PIECES=3\n/);
    expect(step).toMatch(/for piece in \$\(seq 1 "\$PIECES"\); do\n[^\n]*\n\s+stop_dev; boot_dev\n/);
    expect(step).toMatch(/dev-watch\.sh report golden-samples\.log golden-dev\.all\.log "\$\(\(PIECES \+ 1\)\)"/);
  });

  it('runs the chunk number the matrix gives, on every hosted chunk of the six', () => {
    expect(CI).toContain('GOLDEN_CHUNK: ${{ matrix.chunk }}');
    expect(CI).toContain("chunk: ${{ fromJSON(vars.CI_HOSTED == 'off' && '[0]' || '[1,2,3,4,5,6]') }}");
  });

  it('never kills by pattern', () => {
    expect(CI).not.toMatch(/\b(pkill|killall)\b|fuser\s+-k|kill\s+\$\(\s*pgrep/);
  });
});

describe('ci.yml runner to slot mapping', () => {
  const arms = runnerSlotArms(CI);

  it('has one arm per runner and uses each golden slot exactly once', () => {
    expect(arms.length).toBeGreaterThan(0);
    expect(new Set(arms.map((a) => a.runner)).size).toBe(arms.length);
    expect(arms.map((a) => a.slot).sort()).toEqual([...GOLDEN_SLOTS]);
  });

  it('names the runners the runbook names', () => {
    expect(Object.fromEntries(arms.map((a) => [a.runner, a.slot]))).toEqual({ 'velo-server-u': 1, 'velo-isaflow-u2': 2, 'velo-isaflow-u3': 3 });
  });

  it('refuses an unknown runner rather than falling back to Demo', () => {
    expect(CI).toMatch(/\*\)\s*\n\s*echo "::error::runner '\$RUNNER_NAME' has no golden slot[^\n]*\n\s*exit 1/);
  });

  describe('runnerSlotArms', () => {
    const wrap = (arms: string) => `run: |\n  case "$RUNNER_NAME" in\n${arms}\n    *) exit 1 ;;\n  esac\n`;

    it('reads the arms of a case block', () => {
      expect(runnerSlotArms(wrap('    a) slot=1 ;;\n    b) slot=2 ;;'))).toEqual([{ runner: 'a', slot: 1 }, { runner: 'b', slot: 2 }]);
    });

    it('sees a 4th runner that reuses a slot, which the test above then rejects', () => {
      const dup = runnerSlotArms(wrap('    a) slot=1 ;;\n    b) slot=2 ;;\n    c) slot=3 ;;\n    d) slot=3 ;;'));
      expect(dup.map((x) => x.slot).sort()).not.toEqual([...GOLDEN_SLOTS]);
    });

    it('throws when the workflow has no case block', () => {
      expect(() => runnerSlotArms('run: echo hi')).toThrow(/no `case/);
    });
  });
});

// TEXT GUARDS, as above: what the red-chunk evidence step is wired to, not that it uploads (that needs a red hosted chunk).
describe('ci.yml golden failure evidence', () => {
  const from = CI.indexOf('- name: Upload golden failure evidence');
  const upload = CI.slice(from, CI.indexOf('# The required check.', from));

  it('records traces only on a hosted runner, where nothing is a real secret', () => {
    expect(CI).toContain("GOLDEN_EVIDENCE: ${{ runner.environment == 'github-hosted' && '1' || '' }}");
  });

  it('uploads only from a red, non-skipped hosted chunk, and keeps the current piece\'s dev log', () => {
    expect(upload).toContain("if: ${{ failure() && runner.environment == 'github-hosted' && steps.mq.outputs.skip != 'true' }}");
    expect(upload).toContain('uses: actions/upload-artifact@v4');
    for (const p of ['test-results/', 'golden-dev.all.log', 'golden-dev.log', 'golden-samples.log']) expect(upload).toContain(`            ${p}\n`);
  });
});

// TEXT GUARDS: the red specs are named for the aggregate, reporting only.
describe('ci.yml golden failure names', () => {
  const from = CI.indexOf('- name: Name the red specs');
  const step = CI.slice(from, CI.indexOf('# Hosted only, red only:', from));
  const agg = CI.slice(CI.indexOf('- name: Every golden chunk passed?'));

  it('the chunk step runs always, writes only its own chunk output and never fails the job', () => {
    expect(step).toContain("if: ${{ always() && steps.mq.outputs.skip != 'true' }}");
    expect(step).toContain('echo "c${GOLDEN_CHUNK}<<GOLDEN_NAMES_EOF"');
    expect(step).toContain('failed-specs.ts golden-results 2>/dev/null || true');
  });

  it('every chunk run writes a JSON report the step can read', () => {
    expect(CI).toContain('PLAYWRIGHT_JSON_OUTPUT_NAME: golden-results/velo.json');
    expect(readFileSync('scripts/ci/golden-hosted/run-chunk.ts', 'utf8')).toContain('PLAYWRIGHT_JSON_OUTPUT_NAME: `golden-results/p${piece}-i${index}.json`');
  });

  it('the aggregate names red chunks in the log and the step summary, and still ends on the verdict', () => {
    expect(agg).toContain('tee -a "$GITHUB_STEP_SUMMARY"');
    expect(agg).toMatch(/\n          \[ "\$CHUNKS" = "success" \]\n/);
  });
});

// TEXT GUARD: the dev server's heap limit, against what a hosted runner can hold.
describe('ci.yml golden dev server memory', () => {
  const limit = Number(/NODE_OPTIONS: --max-old-space-size=(\d+)/.exec(CI)?.[1]);
  const RUNNER_MB = 16 * 1024; // ubuntu-24.04: 4 vCPU, 16 GB
  const OUTSIDE_HEAP_MB = 1200; // next-server's own non-heap memory (RSS 1172 MB at boot)
  const EVERYTHING_ELSE_MB = 2608; // chromium, postgres, gotrue at the peak of run 45310932416

  it('sets a heap limit', () => { expect(Number.isInteger(limit)).toBe(true); });

  it('is high enough to clear the 7.5-7.8 GB RSS the specs reached (its restart threshold is 80% of it)', () => {
    expect(limit * 0.8 + OUTSIDE_HEAP_MB).toBeGreaterThan(7814 * 1.15);
  });

  it('still fits the runner when V8 uses all of it, with 2 GB left for the OS and spikes (an OOM kill would be worse than a restart)', () => {
    expect(limit + OUTSIDE_HEAP_MB + EVERYTHING_ELSE_MB + 2048).toBeLessThan(RUNNER_MB);
  });
});
