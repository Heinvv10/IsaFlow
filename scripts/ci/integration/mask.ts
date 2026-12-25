/**
 * What is masked in a failed shard's server log before it is printed in the public CI log (the tail: mask-log.ts; the
 * error lines: error-lines.ts). Test names, assertion lines, SQL error codes and constraint names stay readable.
 */

/** A part of an identifier that is a word (camelCase too), capitals, or a short number. */
const PLAIN = /^(?:[a-z]*(?:[A-Z][a-z]+)*|[A-Z]+|\d{1,4})$/;
/** A short code (r2, b1b2, E2E), or words with one short number among them (s18a, emp201Declaration). */
const CODE = /^(?:[A-Za-z0-9]{1,4}|[A-Z]+\d{1,4}|[a-z]*(?:[A-Z][a-z]+)*\d{1,4}(?:[A-Z][a-z]+)*[a-z]?)$/;
const mixed = (part: string): boolean => /\d/.test(part) && /[A-Za-z]/.test(part);

/**
 * A long run with a digit that is not an identifier: keys, hashes, ids. An identifier is words and short numbers with at
 * most two codes, and codes are not most of its parts, so a key written in short groups is masked.
 */
const long = (run: string): string => {
  if (!/\d/.test(run)) return run;
  const parts = run.split(/[-_+=]/).filter((p) => p !== '');
  const codes = parts.filter(mixed).length;
  const identifier = parts.every((p) => PLAIN.test(p) || CODE.test(p)) && codes <= 2 && (parts.length < 2 || codes * 2 <= parts.length);
  return identifier ? run : '[masked]';
};

/** A secret's name and its separator, quoted or not (the quotes escaped too, as inside a JSON log line). */
const named = (names: string): string => `(?:${names})(?:\\\\*["'])?\\s*[=:]\\s*`;
// "pass" and "pwd" only where no letter comes before: SMTP_PASS, not "bypass".
const NAME = 'password|passwd|(?<![A-Za-z])(?:pass|pwd)|secret|token_hash|token|api[_-]?key';
/** An unquoted value: not one already masked, and not a quote (the quoted rule's). */
const VALUE = '(?!\\\\*["\']|\\[masked)[^\\s"\',&;}]+';

/** A JSON web token in a run of its characters: from "eyJ", with two dots later. Each run is read once, however long. */
const webTokens = (text: string): string => text.replace(/[\w.-]+/g, (run) => {
  const at = run.indexOf('eyJ');
  return at >= 0 && /\.[\w-]+\./.test(run.slice(at)) ? `${run.slice(0, at)}[masked]` : run;
});

// Each rule starts where a run starts, or takes the rest of the line: a very long line stays linear. The rules that take a
// whole value or line run first, before another rule's "[masked]" can stand where their match starts; masking twice is harmless.
const RULES: Array<(text: string) => string> = [
  // A cookie line holds several values: everything after its name.
  (t) => t.replace(/(cookies?(?:\\*["'])?\s*[=:]\s*).+/gi, '$1[masked]'),
  // A database's refusal of a whole row.
  (t) => t.replace(/(Failing row contains \().*/gi, '$1[masked])'),
  // What it says of a key, "(column)=(value)": the value only, or the rest of a line cut short.
  (t) => t.replace(/(\)=\()(?:(?:(?!\)=\().)*\)(?!=\()|.*)/g, '$1[masked])'),
  // A statement's parameters, "$1 = value".
  (t) => t.replace(/(\$\d+\s*=\s*)(?:'[^']*(?:''[^']*)*'?|[^\s,'"]+)/g, '$1[masked]'),
  webTokens,
  // Whatever follows "authorization:", its scheme included.
  (t) => t.replace(new RegExp(`(${named('authorization')}(?:\\\\*["'])?)(?:(?:bearer|basic|token|apikey)\\s+)?${VALUE}`, 'gi'), '$1[masked]'),
  // A bare scheme: only a short lowercase word is prose, and "Basic Salary" is the earning's name.
  (t) => t.replace(/\b([Bb]earer|BEARER|[Bb]asic|BASIC)\s+(?![a-z]{1,10}(?![^\s"',;:)\]}])|Salary\b|\[masked)[^\s"',;)\]}]+/g, '$1 [masked]'),
  (t) => t.replace(/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/"']+@/gi, '$1[masked]@'),
  // The last label is letters, so a package path (name@1.2.3) stays.
  (t) => t.replace(/(?<![\w.+-])[\w.+-]+@(?:[\w-]+\.)+[A-Za-z]{2,}/g, '[email]'),
  // A secret's name, then a quoted value.
  (t) => t.replace(new RegExp(`(${named(NAME)}(\\\\*["']))(?:(?!\\2).)+`, 'gi'), '$1[masked]'),
  // Or an unquoted one. Only "token:" may be followed by a word of prose.
  (t) => t.replace(new RegExp(`((?!token:\\s*(?:expired|invalid|missing)\\b)${named(NAME)})${VALUE}`, 'gi'), '$1[masked]'),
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
