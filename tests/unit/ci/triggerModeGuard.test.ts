/**
 * The integration gate's trigger-mode guard (tests/integration/helpers/triggerModeGuard.ts) and the restore helper it
 * and the suites use (triggerModes.ts): what counts as a changed mode, and the exact statement each mode is put back with.
 */
import { describe, expect, it } from 'vitest';
import { ALLOW_MARK, changedModes, createdAndMissing, describeTriggerDrift } from '../../integration/helpers/triggerModeGuard';
import { restoreTriggerModes, withUserTriggersOff } from '../../integration/helpers/triggerModes';

const t = (rel: string, name: string, mode: string) => ({ rel, name, mode });

function recorder(modes: Array<{ rel: string; name: string; mode: string }> = []) {
  const sent: string[] = [];
  return {
    sent,
    query: async (text: string) => {
      sent.push(text.replace(/\s+/g, ' ').trim());
      return { rows: text.includes('FROM pg_trigger') ? modes : [] };
    },
  };
}

describe('changedModes', () => {
  it('reports a trigger present before and after whose mode differs, with both modes', () => {
    const before = [t('payroll_bank_files', 'payroll_bank_files_guard', 'A'), t('x', 'same', 'O')];
    const after = [t('payroll_bank_files', 'payroll_bank_files_guard', 'O'), t('x', 'same', 'O')];
    expect(changedModes(before, after)).toEqual([{ rel: 'payroll_bank_files', name: 'payroll_bank_files_guard', was: 'A', now: 'O' }]);
  });

  it('ignores a trigger the file created or dropped (createdAndMissing reports those)', () => {
    expect(changedModes([t('x', 'dropped', 'A')], [t('x', 'created', 'D')])).toEqual([]);
  });

  it('a trigger dropped and recreated in another mode is the same name with a new mode: reported', () => {
    expect(changedModes([t('x', 'g', 'A')], [t('x', 'g', 'O')])).toEqual([{ rel: 'x', name: 'g', was: 'A', now: 'O' }]);
  });
});

describe('createdAndMissing / describeTriggerDrift', () => {
  const cm = createdAndMissing([t('x', 'gone', 'A'), t('x', 'kept', 'A')], [t('x', 'kept', 'A'), t('y', 'new', 'O')]);

  it('lists the triggers only the after read has and only the before read has', () => {
    expect(cm).toEqual({ created: ['y.new'], missing: ['x.gone'] });
  });

  it('fails a file that created or dropped one, naming each and the opt-out', () => {
    const msg = describeTriggerDrift('a.int.test.ts', [], cm, false)!;
    expect(msg).toContain('y.new');
    expect(msg).toContain('x.gone');
    expect(msg).toContain('trigger-guard-allow');
  });

  it('a declared opt-out lets created / missing through but never a changed mode', () => {
    expect(describeTriggerDrift('a', [], cm, true)).toBeNull();
    expect(describeTriggerDrift('a', [{ rel: 'x', name: 'g', was: 'A', now: 'O' }], cm, true)).toContain('x.g: A -> O');
  });

  it('a failed restore is reported together with the diff, not instead of it', () => {
    const msg = describeTriggerDrift('a', [{ rel: 'x', name: 'g', was: 'A', now: 'O' }], { created: [], missing: [] }, false, new Error('permission denied'))!;
    expect(msg).toContain('x.g: A -> O');
    expect(msg).toContain('permission denied');
  });

  it('the opt-out needs a reason', () => {
    expect(ALLOW_MARK.test('// trigger-guard-allow: builds its own audit trigger')).toBe(true);
    expect(ALLOW_MARK.test('// trigger-guard-allow:')).toBe(false);
  });
});

describe('restoreTriggerModes / withUserTriggersOff', () => {
  it('puts each trigger back with its own mode, quoting the name', async () => {
    const db = recorder();
    await restoreTriggerModes(db, [t('a', 'g1', 'A'), t('a', 'g2', 'O'), t('a', 'g"3', 'R'), t('a', 'g4', 'D')]);
    expect(db.sent).toEqual([
      'ALTER TABLE a ENABLE ALWAYS TRIGGER "g1"', 'ALTER TABLE a ENABLE TRIGGER "g2"',
      'ALTER TABLE a ENABLE REPLICA TRIGGER "g""3"', 'ALTER TABLE a DISABLE TRIGGER "g4"',
    ]);
  });

  it('switches the table\'s triggers off for fn and back as found, even when fn throws', async () => {
    const db = recorder([t('payroll_bank_files', 'payroll_bank_files_guard', 'A')]);
    await expect(withUserTriggersOff(db, 'payroll_bank_files', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(db.sent.slice(1)).toEqual([
      'ALTER TABLE payroll_bank_files DISABLE TRIGGER USER', 'ALTER TABLE payroll_bank_files ENABLE ALWAYS TRIGGER "payroll_bank_files_guard"',
    ]);
  });

  it('when fn AND the restore both throw, fn\'s error is rethrown with the restore error attached', async () => {
    const db = recorder([t('a', 'g', 'A')]);
    const q = db.query;
    db.query = async (text: string) => { if (text.includes('ENABLE ALWAYS')) throw new Error('restore broke'); return q(text); };
    const err = await withUserTriggersOff(db, 'a', async () => { throw new Error('boom'); }).catch((e: unknown) => e as Error & { restoreError?: Error });
    expect(err.message).toContain('boom');
    expect(err.message).toContain('restore broke');
    expect(err.restoreError?.message).toBe('restore broke');
  });

  it('refuses a mode it does not know rather than guessing', async () => {
    await expect(restoreTriggerModes(recorder(), [t('a', 'g', 'Z')])).rejects.toThrow('unknown mode Z');
  });
});
