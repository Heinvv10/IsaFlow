/** THROWAWAY spike helper — never merge. Percentiles for measurement output. */
export function pct(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i]!;
}
export const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return {n: s.length, min: s[0] ?? 0, p50: pct(s, 50), p95: pct(s, 95), p99: pct(s, 99),
    max: s[s.length - 1] ?? 0, mean: s.length ? s.reduce((a, b) => a + b, 0) / s.length : 0,
    sum: s.reduce((a, b) => a + b, 0)};
};
export const loadavg = () => Number(require('node:fs').readFileSync('/proc/loadavg', 'utf8').split(' ')[0]);
