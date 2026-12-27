/**
 * useBankTxCompactView - whether the bank grid draws its compact allocation view (#1658).
 *
 * Every account filed under a bank account group opens compact, every other account in the full view. Grouping is the
 * only test (pay cards are what is normally grouped; the schema does not mark them, and a group's name is not read).
 * The user's choice is remembered in this browser, separately for the two kinds, so switching one never changes the other.
 */

import { useEffect, useState } from 'react';

const KINDS = {
  payCard: { key: 'isaflow_bank_compact_paycard', fallback: true },
  other: { key: 'isaflow_bank_compact', fallback: false },
} as const;

type Choices = Record<keyof typeof KINDS, boolean>;

export function useBankTxCompactView(isPayCard: boolean) {
  const [choices, setChoices] = useState<Choices>({ payCard: KINDS.payCard.fallback, other: KINDS.other.fallback });
  // Read after mount: storage is browser-only.
  useEffect(() => {
    const read = ({ key, fallback }: { key: string; fallback: boolean }) => {
      const stored = localStorage.getItem(key);
      return stored === null ? fallback : stored === 'true';
    };
    setChoices({ payCard: read(KINDS.payCard), other: read(KINDS.other) });
  }, []);
  const kind: keyof typeof KINDS = isPayCard ? 'payCard' : 'other';
  const toggleCompact = () => {
    const next = !choices[kind];
    setChoices((prev) => ({ ...prev, [kind]: next }));
    localStorage.setItem(KINDS[kind].key, String(next));
  };
  return { compact: choices[kind], toggleCompact };
}
