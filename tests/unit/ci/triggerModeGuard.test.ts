/**
 * The integration gate's trigger-mode guard (tests/integration/helpers/triggerModeGuard.ts) and the restore helper it
 * and the suites use (triggerModes.ts): what counts as a changed mode, and the exact statement each mode is put back with.
 */
import { describe, expect, it } from 'vitest';
import { changedModes } from '../../integration/helpers/triggerModeGuard';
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

  it('ignores a trigger the file created or dropped', () => {
    expect(changedModes([t('x', 'dropped', 'A')], [t('x', 'created', 'D')])).toEqual([]);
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

  it('refuses a mode it does not know rather than guessing', async () => {
    await expect(restoreTriggerModes(recorder(), [t('a', 'g', 'Z')])).rejects.toThrow('unknown mode Z');
  });
});
