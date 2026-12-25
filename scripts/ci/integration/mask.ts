/**
 * What is masked in a failed shard's server log before it is printed in the public CI log (the tail: mask-log.ts; the
 * error lines: error-lines.ts). Test names, assertion lines, SQL error codes and constraint names stay readable.
 */

/** A part of an identifier: a word (camelCase too) with at most one short number, a short number, or a short code (r2, b1b2). */
const WORD = /^(?:[a-z]*(?:[A-Z][a-z]+)*\d{0,4}(?:[A-Z][a-z]+)*[a-z]?|[A-Z]+\d{0,4}|\d{1,4}[a-z]?|[a-z0-9]{1,8}|[A-Z0-9]{1,8})$/;

/** A long run with a digit that is not made of words: keys, hashes, ids. */
const long = (run: string): string =>
  !/\d/.test(run) || run.split(/[-_+=]/).every((part) => WORD.test(part)) ? run : '[masked]';

const NAME = '(?:password|passwd|secret|token|api[_-]?key|authorization|cookie)';

// Each rule starts where a run starts (the lookbehinds): a very long line stays linear.
const RULES: Array<(text: string) => string> = [
  (t) => t.replace(/eyJ[\w-]*\.[\w-]+\.[\w-]*/g, '[masked]'),
  // Eight or more that are not one plain word, so "a basic overtime day" stays.
  (t) => t.replace(/\b(bearer|basic)\s+(?![A-Za-z]+(?![^\s"',;:)\]]))[^\s"']{8,}/gi, '$1 [masked]'),
  (t) => t.replace(/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/"']+@/gi, '$1[masked]@'),
  // The last label is letters, so a package path (name@1.2.3) stays.
  (t) => t.replace(/(?<![\w.+-])[\w.+-]+@(?:[\w-]+\.)+[A-Za-z]{2,}/g, '[email]'),
  // A secret's name, then a quoted value (the quotes escaped too, as inside a JSON log line), or one after "=".
  (t) => t.replace(new RegExp(`(${NAME}(?:\\\\*["'])?\\s*[=:]\\s*(\\\\*["']))(?:(?!\\2).)+`, 'gi'), '$1[masked]'),
  (t) => t.replace(new RegExp(`(${NAME}=)(?!\\\\*["']|\\[masked)[^\\s"',&;}]+`, 'gi'), '$1[masked]'),
  // After ":" without quotes, one plain word is prose ("token: expired").
  (t) => t.replace(new RegExp(`(${NAME}:\\s*(?:(?:bearer|basic)\\s+)?)(?!\\d{3}\\b)(?![A-Za-z]+(?![\\w+/=.-]))[^\\s"',&;}\\[]+`, 'gi'), '$1[masked]'),
  // A test file's own name is from the repository and stays.
  (t) => t.replace(/(?<![A-Za-z0-9+_=-])[A-Za-z0-9+_=-]{16,}(?![A-Za-z0-9+_=-])(?!(?:\.int)?\.test\.tsx?)/g, long),
];

export const mask = (text: string): string => RULES.reduce((t, rule) => rule(t), text);

/** One log line, safe to print: masked, without control characters (a tab stays), and never a GitHub workflow command. */
export function printableLine(line: string): string {
  /* eslint-disable no-control-regex */
  const plain = line.replace(/\u001b\[[0-9;]*m/g, '').replace(/[\u0000-\u0008\u000a-\u001f\u007f\u2028\u2029]+/g, ' ');
  /* eslint-enable no-control-regex */
  return mask(plain).replaceAll('##[', '## [').replace(/^(\s*)::/, '$1: :');
}
