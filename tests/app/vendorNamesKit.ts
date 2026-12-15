// Finds the default service name in app, CLI, and host TypeScript strings and template parts.
// Screens show the name from the control file (names.service), so the default is never written in a string.
// Provider and model names are not scanned: the CLI prints them. Connector and control source, comments, and
// identifiers are not scanned.
import { readdirSync } from 'node:fs';
import { parseSync, Visitor } from 'vite';
// @ts-expect-error the script is plain JavaScript
import { allowanceProblems, groupMatches } from '../../scripts/allowance.mjs';

// The default service name; a screen takes it from the control file instead.
const DEFAULT_SERVICE_NAME = 'Intel' + 'ligence';
// in any case, so a name written in capitals or lower case is caught too
export const SERVICE_NAME = new RegExp(`\\b${DEFAULT_SERVICE_NAME}\\b`, 'i');
const EACH_SERVICE_NAME = new RegExp(SERVICE_NAME.source, 'gi');

/** A match for the allowance: `line` is the trimmed source line, `number` is for display. */
export interface NameMatch { file: string; kind: string; line: string; number?: number }

/**
 * Each occurrence of the service name in a string literal, template part or JSX text, one match per occurrence at
 * its own line. The text is read as written; a name built from an escape sequence is recorded at the start of its
 * literal.
 */
export function serviceNameMatchesIn(file: string, source: string): NameMatch[] {
  const found: NameMatch[] = [];
  const rows = source.split('\n');
  const lineAt = (offset: number) => source.slice(0, offset).split('\n').length;
  const record = (offset: number) => {
    const number = lineAt(offset);
    found.push({ file, kind: 'vendor', line: rows[number - 1].trim(), number });
  };
  const check = (start: number, end: number, text: string) => {
    const written = [...source.slice(start, end).matchAll(EACH_SERVICE_NAME)];
    if (written.length === 0 && SERVICE_NAME.test(text)) record(start);
    for (const match of written) record(start + (match.index ?? 0));
  };
  const parsed = parseSync(file, source);
  if (parsed.errors.length) throw new Error(`${file} does not parse: ${parsed.errors[0].message}`);
  new Visitor({
    Literal(node) {
      if (typeof node.value === 'string') check(node.start, node.end, node.value);
    },
    TemplateLiteral(node) {
      for (const part of node.quasis) check(part.start, part.end, part.value.cooked ?? '');
    },
    JSXText: (node) => check(node.start, node.end, node.value),
  }).visit(parsed.program);
  return found;
}

const PUBLIC_SOURCE = /^src\/(app|cli|host)\//;

function appNameMatches(files: string[], readSource: (file: string) => string): NameMatch[] {
  const scanned = files.filter((file) => PUBLIC_SOURCE.test(file));
  return scanned.flatMap((file) => serviceNameMatchesIn(file, readSource(file)));
}

interface NameAllowance extends Omit<NameMatch, 'number'> {
  count: number;
  issue?: number;
  decision?: string;
}

export function serviceNameProblems(
  files: string[],
  readSource: (file: string) => string,
  allowance: NameAllowance[],
  options: { decisions: string[]; verified: string[] },
): string[] {
  return allowanceProblems(groupMatches(appNameMatches(files, readSource)), allowance, options);
}

/** Every TypeScript source under src, with `/` separators. */
export function srcSources(): string[] {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
    .map((file) => `src/${file.replaceAll('\\', '/')}`);
  return files.filter((file) => /\.tsx?$/.test(file)).sort();
}
