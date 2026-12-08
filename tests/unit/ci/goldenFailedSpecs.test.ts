import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { failedSpecs, failedSpecsInDir } from '../../../scripts/ci/golden-hosted/failed-specs';

const report = {
  suites: [{
    title: 'z11-kit-select.spec.ts', file: 'z11-kit-select.spec.ts',
    specs: [{ title: 'passes', ok: true, file: 'z11-kit-select.spec.ts', line: 10, column: 5 }],
    suites: [{
      title: 'kit select',
      specs: [{ title: 'keyboard only\nflow', ok: false, file: 'z11-kit-select.spec.ts', line: 44, column: 5 }],
    }],
  }],
  errors: [],
};

describe('failed-specs', () => {
  it('names only the red specs, with location and describe titles on one line', () => {
    expect(failedSpecs(report)).toEqual(['z11-kit-select.spec.ts:44:5 › kit select › keyboard only flow']);
  });

  it('names nothing for a green report', () => {
    expect(failedSpecs({ suites: [{ title: 'a.spec.ts', specs: [{ title: 't', ok: true }] }], errors: [] })).toEqual([]);
  });

  it('reports a failure outside any spec (global setup) and strips colour codes', () => {
    expect(failedSpecs({ suites: [], errors: [{ message: '\u001b[31mglobal setup\u001b[39m\nfailed' }] })).toEqual(['global error: global setup failed']);
  });

  it('reads every report in a directory, skips non-JSON files and flags an unreadable one', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'golden-results-'));
    writeFileSync(path.join(dir, 'p1-i0.json'), JSON.stringify(report));
    writeFileSync(path.join(dir, 'p2-i0.json'), '{ truncated');
    writeFileSync(path.join(dir, 'notes.txt'), 'x');
    const out = failedSpecsInDir(dir);
    expect(out[0]).toBe('z11-kit-select.spec.ts:44:5 › kit select › keyboard only flow');
    expect(out[1]).toMatch(/^unreadable report p2-i0\.json/);
    expect(out).toHaveLength(2);
  });
});
