/**
 * WizardParts — shared UI atoms for ExternalMigrationWizard.
 * Extracted to keep ExternalMigrationWizard.tsx under 300 lines.
 */

import { useState, useRef } from 'react';
import { CheckCircle2, Upload, Loader2, RotateCcw } from 'lucide-react';
import { apiFetch, assertOk, apiErrorMessage } from '@/lib/apiFetch';
import type { MigrationSource } from '@/modules/accounting/services/core/migrationParserService';
import type { RollbackResult } from '@/modules/accounting/services/core/migrationExecuteService';

type Step = 'upload' | 'mapping' | 'review' | 'verify';

// ── Step indicator ────────────────────────────────────────────────────────────

export function StepIndicator({ step }: { step: Step }) {
  const steps: { id: Step; label: string }[] = [
    { id: 'upload', label: 'Upload' },
    { id: 'mapping', label: 'Mapping' },
    { id: 'review', label: 'Review' },
    { id: 'verify', label: 'Verify' },
  ];
  const idx = steps.findIndex(s => s.id === step);
  return (
    <div className="flex items-center gap-2">
      {steps.map((s, i) => (
        <div key={s.id} className="flex items-center gap-2">
          <div className={`flex items-center justify-center w-6 h-6 rounded-full text-xs font-bold ${i <= idx ? 'bg-blue-500 text-white' : 'bg-[var(--ff-bg-primary)] text-[var(--ff-text-tertiary)]'}`}>
            {i < idx ? <CheckCircle2 className="h-3.5 w-3.5" /> : i + 1}
          </div>
          <span className={`text-xs ${i === idx ? 'text-[var(--ff-text-primary)] font-medium' : 'text-[var(--ff-text-tertiary)]'}`}>
            {s.label}
          </span>
          {i < steps.length - 1 && <div className="w-6 h-px bg-[var(--ff-border-light)]" />}
        </div>
      ))}
    </div>
  );
}

// ── File upload zone ──────────────────────────────────────────────────────────

export function FileUploadZone({ label, hint, required, count, loading, onFile }: {
  label: string; hint: string; required?: boolean; count: number;
  loading: boolean; onFile: (f: File) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <div className="bg-[var(--ff-bg-secondary)] rounded-lg border border-[var(--ff-border-light)] p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-[var(--ff-text-primary)]">
            {label} {required && <span className="text-red-400 text-xs">*required</span>}
          </p>
          <p className="text-xs text-[var(--ff-text-tertiary)] mt-0.5">{hint}</p>
          {count > 0 && <p className="text-xs text-teal-400 mt-1">{count} records parsed</p>}
        </div>
        <div className="shrink-0">
          {loading ? (
            <Loader2 className="h-5 w-5 animate-spin text-blue-400" />
          ) : (
            <>
              <input
                ref={inputRef}
                type="file"
                accept=".csv,.txt,.xlsx"
                className="hidden"
                onChange={e => { const f = e.target.files?.[0]; if (f) onFile(f); }}
              />
              <button
                onClick={() => inputRef.current?.click()}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${count > 0 ? 'bg-teal-500/10 text-teal-400 hover:bg-teal-500/20' : 'bg-blue-500/10 text-blue-400 hover:bg-blue-500/20'}`}
              >
                <Upload className="h-3.5 w-3.5" />
                {count > 0 ? 'Re-upload' : 'Upload'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Summary card ──────────────────────────────────────────────────────────────

export function SummaryCard({ label, value }: { label: string; value: number }) {
  return (
    <div className="p-3 rounded-lg bg-[var(--ff-bg-primary)]">
      <p className="text-xs text-[var(--ff-text-tertiary)]">{label}</p>
      <p className="text-xl font-bold text-[var(--ff-text-primary)]">{value}</p>
    </div>
  );
}

// ── Verify table ──────────────────────────────────────────────────────────────

export interface VerifyEntry {
  accountCode: string;
  sourceName: string;
  sourceBalance: number;
  isaflowBalance: number;
  difference: number;
  matched: boolean;
}

export function VerifyTable({ results }: { results: VerifyEntry[] }) {
  const allMatched = results.every(r => r.matched);
  return (
    <div className="rounded-lg border border-[var(--ff-border-light)] overflow-hidden max-lg:overflow-x-auto">
      <div className={`px-4 py-2 text-sm font-medium ${allMatched ? 'bg-teal-500/10 text-teal-400' : 'bg-amber-500/10 text-amber-400'}`}>
        {allMatched ? 'All balances matched' : `${results.filter(r => !r.matched).length} balance(s) differ`}
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-[var(--ff-border-light)] bg-[var(--ff-bg-primary)]">
            <th className="text-left px-3 py-2 text-[var(--ff-text-secondary)]">Account</th>
            <th className="text-right px-3 py-2 text-[var(--ff-text-secondary)]">Source</th>
            <th className="text-right px-3 py-2 text-[var(--ff-text-secondary)]">IsaFlow</th>
            <th className="text-right px-3 py-2 text-[var(--ff-text-secondary)]">Diff</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--ff-border-light)]">
          {results.map(r => (
            <tr key={r.accountCode} className={r.matched ? '' : 'bg-red-500/5'}>
              <td className="px-3 py-2 text-[var(--ff-text-primary)]">
                <span className="font-mono text-xs mr-2">{r.accountCode}</span>{r.sourceName}
              </td>
              <td className="px-3 py-2 text-right tabular-nums text-xs">{r.sourceBalance.toFixed(2)}</td>
              <td className="px-3 py-2 text-right tabular-nums text-xs">{r.isaflowBalance.toFixed(2)}</td>
              <td className={`px-3 py-2 text-right tabular-nums text-xs ${r.matched ? 'text-teal-400' : 'text-red-400'}`}>
                {r.difference.toFixed(2)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ── Rollback button ───────────────────────────────────────────────────────────

export function RollbackButton({ source }: { source: MigrationSource }) {
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<(RollbackResult & { runs: number }) | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleRollback = async () => {
    if (!confirm(`This will delete the GL accounts imported from ${source}, except any already in use. Continue?`)) return;
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch('/api/accounting/migration-rollback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source }),
      });
      await assertOk(res, 'Could not roll back the import - try again');
      const { data } = await res.json() as { data: RollbackResult };
      // Totals across "Continue rollback" passes: an account kept in an earlier
      // pass is untagged, so no later answer mentions it — only this can.
      setResult(prev => ({ ...data, deleted: (prev?.deleted ?? 0) + data.deleted, retained: (prev?.retained ?? 0) + data.retained,
        retainedCodes: [...(prev?.retainedCodes ?? []), ...data.retainedCodes], runs: (prev?.runs ?? 0) + 1 }));
    } catch (err) {
      setError(apiErrorMessage(err, 'Could not roll back the import - try again'));
    } finally {
      setLoading(false);
    }
  };

  // A partial rollback must not read as a clean one: accounts other records
  // still point at are kept, and the operator is told which and why.
  // `remaining`: a large rollback is done in more than one request, so until it
  // is 0 the button stays and says what is left.
  if (result && !result.remaining) {
    // The totals are this page's own: after a reload between runs they start again, so a result
    // that took more than one run says what it covers.
    const several = result.runs > 1;
    const scope = several ? ` These figures cover this session's ${result.runs} runs only — a run made before the page was reloaded is not counted.` : '';
    return result.retained === 0
      ? <span className="text-xs text-teal-400">Rollback complete — {result.deleted} accounts removed{several ? ' in this session.' : ''}{scope}</span>
      : (
        <span className="text-xs text-amber-400">
          {result.deleted} accounts removed{several ? ' in this session' : ''}; {result.retained} kept because they are in use
          ({result.retainedCodes.join(', ')}). The imported opening-balance journal is not reversed.{scope}
        </span>
      );
  }

  return (
    <div className="flex items-center gap-2">
      <button
        onClick={handleRollback}
        disabled={loading}
        className="flex items-center gap-1.5 text-xs text-[var(--ff-text-tertiary)] hover:text-red-400 disabled:opacity-50"
      >
        <RotateCcw className="h-3.5 w-3.5" />
        {loading ? 'Rolling back...' : result ? 'Continue rollback' : 'Rollback import'}
      </button>
      {result && !loading && (
        <span className="text-xs text-amber-400">
          {result.deleted} accounts removed so far; {result.remaining} still to go — run it again to continue.
        </span>
      )}
      {error && <span className="text-xs text-red-400">{error}</span>}
    </div>
  );
}
