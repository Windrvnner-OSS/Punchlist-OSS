// Finds vendor and service names in app, CLI, and host TypeScript strings and template parts.
// Connector and control source, fixed protocol inputs, comments, and identifiers are not scanned.
import { readdirSync } from 'node:fs';
import { parseSync, Visitor } from 'vite';
// @ts-expect-error the script is plain JavaScript
import { allowanceProblems, groupMatches } from '../../scripts/allowance.mjs';

// Model vendors and providers, their model families, and the default service name.
const NAMES = ['Cla' + 'ude', 'Anthropic', 'ChatGPT', 'GPT', 'OpenAI', 'Copilot', 'Gemini', 'Cohere', 'Mistral',
  'Llama', 'North', 'Haiku', 'Sonnet', 'Opus', 'Azure', 'Bedrock', 'Vertex', 'Intel' + 'ligence',
  'Codex', 'AWS', 'Amazon', 'Microsoft', 'Google'];
// in any case, so a name written in capitals or lower case is caught too
export const VENDOR = new RegExp(`\\b(${NAMES.join('|')})\\b`, 'i');
const EACH_VENDOR = new RegExp(VENDOR.source, 'gi');

interface HostInput {
  after: RegExp;
  values: readonly string[];
}

// The window removal moved these protocol inputs into the host. Do not exclude the surrounding error text.
const HOST_INPUTS: Partial<Record<string, readonly HostInput[]>> = {
  'src/host/chatgptSignIn.ts': [
    { after: /^const ISSUER =\s*$/, values: ['https://auth.openai.com'] },
    { after: /^const RESOURCE =\s*$/, values: ['https://api.openai.com/v1'] },
    { after: /^const PLAN_SCOPE =\s*$/, values: ['chatgpt.tokens.use.direct'] },
  ],
  'src/host/providerSignIn.ts': [
    { after: /^case\s+$/, values: ['azure', 'bedrock'] },
    { after: /(?:^|[\s{])scope:\s*$/, values: ['https://cognitiveservices.azure.com/.default'] },
  ],
  'src/host/hostAccount.ts': [{ after: /^case\s+$/, values: ['north', 'vertex'] }],
  'src/host/vertexSignIn.ts': [
    { after: /(?:^|[\s{])authorize:\s*$/, values: ['https://accounts.google.com/o/oauth2/v2/auth'] },
  ],
  'src/host/platform.ts': [
    { after: /^const key =\s*$/, values: [String.raw`HKLM\SOFTWARE\Microsoft\Cryptography`] },
  ],
};

function isHostInput(file: string, source: string, start: number, value: string): boolean {
  const inputs = HOST_INPUTS[file];
  if (!inputs) return false;
  const before = source.slice(source.lastIndexOf('\n', start - 1) + 1, start).trimStart();
  return inputs.some(({ after, values }) => values.includes(value) && after.test(before));
}

/** A match for the allowance: `line` is the trimmed source line, `number` is for display. */
export interface VendorMatch { file: string; kind: string; line: string; number?: number }

/**
 * Each occurrence of a vendor name in a string literal, template part or JSX text, one match per occurrence at its own
 * line. The text is read as written; a name built from an escape sequence is recorded at the start of its literal.
 */
export function vendorMatchesIn(file: string, source: string): VendorMatch[] {
  const found: VendorMatch[] = [];
  const rows = source.split('\n');
  const lineAt = (offset: number) => source.slice(0, offset).split('\n').length;
  const record = (offset: number) => {
    const number = lineAt(offset);
    found.push({ file, kind: 'vendor', line: rows[number - 1].trim(), number });
  };
  const check = (start: number, end: number, text: string) => {
    const written = [...source.slice(start, end).matchAll(EACH_VENDOR)];
    if (written.length === 0 && VENDOR.test(text)) record(start);
    for (const match of written) record(start + (match.index ?? 0));
  };
  const parsed = parseSync(file, source);
  if (parsed.errors.length) throw new Error(`${file} does not parse: ${parsed.errors[0].message}`);
  new Visitor({
    Literal(node) {
      if (typeof node.value === 'string' && !isHostInput(file, source, node.start, node.value)) {
        check(node.start, node.end, node.value);
      }
    },
    TemplateLiteral(node) {
      for (const part of node.quasis) check(part.start, part.end, part.value.cooked ?? '');
    },
    JSXText: (node) => check(node.start, node.end, node.value),
  }).visit(parsed.program);
  return found;
}

const PUBLIC_SOURCE = /^src\/(app|cli|host)\//;

function appVendorMatches(files: string[], readSource: (file: string) => string): VendorMatch[] {
  return files.filter((file) => PUBLIC_SOURCE.test(file)).flatMap((file) => vendorMatchesIn(file, readSource(file)));
}

interface VendorAllowance extends Omit<VendorMatch, 'number'> {
  count: number;
  issue?: number;
  decision?: string;
}

export function appVendorProblems(
  files: string[],
  readSource: (file: string) => string,
  allowance: VendorAllowance[],
  options: { decisions: string[]; verified: string[] },
): string[] {
  return allowanceProblems(groupMatches(appVendorMatches(files, readSource)), allowance, options);
}

/** Every TypeScript source under src, with `/` separators. */
export function srcSources(): string[] {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
    .map((file) => `src/${file.replaceAll('\\', '/')}`);
  return files.filter((file) => /\.tsx?$/.test(file)).sort();
}
