/** What posting a credit note that names no bill does with the money. */
export function SupplierCreditKeepChoice({ keep, onKeep }: { keep: boolean; onKeep: (keep: boolean) => void }) {
  return (
    <fieldset className="space-y-1 text-sm text-slate-700 dark:text-slate-300">
      <legend className="font-medium mb-1">When posted</legend>
      <label className="flex items-center gap-2">
        <input type="radio" name="credit-apply" checked={!keep} onChange={() => onKeep(false)} />
        Lower the supplier&apos;s open bills, oldest first
      </label>
      <label className="flex items-center gap-2">
        <input type="radio" name="credit-apply" checked={keep} onChange={() => onKeep(true)} />
        Keep on the supplier&apos;s account
      </label>
      <p className="text-xs text-slate-500 dark:text-slate-400">You cannot yet apply it to a later bill on this page.</p>
    </fieldset>
  );
}
