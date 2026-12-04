import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { committedJson, decisionEntries } from './allowance.mjs';
import { allowedPaths, checkHistory, compareHits, entryKey } from './ui-operation-allowance.mjs';
import { displaySymbols, scanOperationSymbols } from './ui-operation-symbols.mjs';

const baselineFile = 'scripts/ui-operations-baseline.json';
const groups = [
  'Raw record commands, deal load/check/index and on-demand reads',
  'Install, preferences and window lifecycle',
  'Conversations, diligence and durable drafts',
  'File workflows, imports, logs and exports outside the migrated recovery path',
];

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
function checkGroups(baseline) {
  const names = baseline.map(({ group }) => group);
  if (new Set(names).size !== names.length || names.some((name) => !groups.includes(name))) {
    throw new Error('Unexpected temporary operation group');
  }
  const paths = baseline.flatMap(allowedPaths);
  if (new Set(paths.map(entryKey)).size !== paths.length) throw new Error('Duplicate temporary operation path');
}

function checkDecisions() {
  const recorded = decisionEntries(readFileSync('docs/decisions.md', 'utf8'));
  const verified = readJson('scripts/verified-decisions.json');
  const exact = new Map([
    [1384, verified.find((line) => line.endsWith('(#1384).'))],
    [1619, 'The window, a command-line program and an MCP server call one list of actions that runs in the backend, '
      + 'and only display work stays in the window (#1619).'],
  ]);
  return [...new Set(displaySymbols.values())].flatMap((issue) => {
    const decision = exact.get(issue);
    return decision && recorded.includes(decision)
      ? [] : [`Missing verified presentation or catalog decision (#${issue})`];
  });
}

const files = readdirSync('src', { recursive: true, withFileTypes: true })
  .filter((entry) => /\.tsx?$/.test(entry.name) && statSync(path.join(entry.parentPath, entry.name)).isFile())
  .map((entry) => path.join(entry.parentPath, entry.name))
  .sort();
const hits = scanOperationSymbols(process.cwd(), files);
if (process.argv.includes('--list')) {
  console.log(JSON.stringify(hits, null, 2));
} else {
  const baseline = readJson(baselineFile);
  checkGroups(baseline);
  const history = checkHistory(baseline, committedJson(baselineFile));
  const problems = [...checkDecisions(), ...history, ...compareHits(hits, baseline)];
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exitCode = 1;
  }
}
