/**
 * The migration wizard's one CSV reader.
 *
 * `comments: '#'`: templates downloaded before the guidance moved out of the
 * file carry `# ...` lines, and Papa read each one as a data row — a customer
 * called "# name: required". Skipping them keeps those files importable.
 * `skipEmptyLines: 'greedy'` also drops rows of only blank cells (",,,,"),
 * which spreadsheet exports append.
 */
export interface ParsedCsv {
  data: Array<Record<string, string>>;
  fields: string[];
}

/** In order of preference when the header line holds two of them equally often. */
const DELIMITERS = [',', ';', '\t', '|'];

/**
 * The delimiter the header line uses most, outside quoted cells; a comma when it
 * has none (a single column). Papa's own guess weighs the data rows too, and
 * uneven rows with `;` or `|` inside cells could outvote the file's real one.
 */
function headerDelimiter(input: string): string {
  const text = input.replace(/^\uFEFF/, '');
  const counts = DELIMITERS.map(() => 0);
  let quoted = false;
  let cellStart = true;
  let hasText = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charAt(i);
    const at = DELIMITERS.indexOf(ch);
    if (quoted) {
      if (ch !== '"') hasText ||= ch.trim() !== '';
      else if (text[i + 1] === '"') i++;
      else quoted = false;
    } else if (ch === '\n' || ch === '\r') {
      if (hasText) break;
      counts.fill(0); // a blank line, or one of only empty cells: not the header
      cellStart = true;
    } else if (ch === '#' && (i === 0 || text[i - 1] === '\n' || text[i - 1] === '\r')) {
      while (i + 1 < text.length && text[i + 1] !== '\n' && text[i + 1] !== '\r') i++;
    } else if (at >= 0) {
      counts[at] = (counts[at] ?? 0) + 1;
      cellStart = true;
    } else {
      if (ch === '"' && cellStart) quoted = true;
      else hasText ||= ch.trim() !== '';
      cellStart = false;
    }
  }
  return DELIMITERS[counts.indexOf(Math.max(...counts))] ?? ',';
}

export async function parseMigrationCsv(input: File | string): Promise<ParsedCsv> {
  // Loaded on demand, as the pages always did: papaparse stays out of the page bundle.
  const papa = (await import('papaparse')).default;
  const base = {
    header: true as const,
    skipEmptyLines: 'greedy' as const,
    comments: '#',
    // Papa calls this with the text it is about to parse, for a string or a File.
    delimiter: headerDelimiter,
    transformHeader: (h: string) => h.trim(),
  };
  if (typeof input === 'string') {
    const r = papa.parse<Record<string, string>>(input, base);
    return { data: r.data, fields: r.meta.fields ?? [] };
  }
  return new Promise((resolve, reject) => {
    papa.parse<Record<string, string>>(input, {
      ...base,
      complete: ({ data, meta }) => resolve({ data, fields: meta.fields ?? [] }),
      error: (err: Error) => reject(err),
    });
  });
}
