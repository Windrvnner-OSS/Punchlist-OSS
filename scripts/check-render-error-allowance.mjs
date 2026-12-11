// Compare exact suppressed Biome spans with the manifest, then ratchet them against main.
import { spawnSync } from 'node:child_process';
import {
  closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { committedJson, describe, git, groupMatches, keyOf, mergeBase } from './allowance.mjs';
import { growthProblems } from './check-allowance-history.mjs';

const manifest = 'scripts/render-error-allowance.json';
// Only the introducing branch seeds entries, from the audited pre-change checkout (#2039).
const seed = '40459b4d4e7d1599234a56119badba1b88ee0ace';
const owner = 'src/domain/result.ts';
const plugins = ['render-the-error.grit', 'keep-the-error.grit'];
const rawMessage = 'Use a checked diagnostic helper for Result fields.';
const legacyMessage = 'Use errorText for a thrown diagnostic.';
const marker = /^\s*\/\/ biome-ignore lint\/plugin: render-error allowance, area PR ([1-9]\d*)\s*$/;
const biome = path.resolve('node_modules/@biomejs/biome/bin/biome');

function lintScratch(dir, sync) {
  const args = [biome, 'lint', '--only=plugin', '--reporter=json', '--max-diagnostics=none', 'src'];
  const output = path.join(dir, 'diagnostics.json');
  const errors = path.join(dir, 'biome.stderr');
  const stdout = openSync(output, 'w');
  try {
    const stderr = openSync(errors, 'w');
    try {
      const run = sync(process.execPath, args, { cwd: dir, stdio: ['ignore', stdout, stderr] });
      if (run.error || (run.status !== 0 && run.status !== 1)) {
        throw new Error(`Could not inventory Biome diagnostics: ${readFileSync(errors, 'utf8')}`, {
          cause: run.error,
        });
      }
    } finally {
      closeSync(stderr);
    }
  } finally {
    closeSync(stdout);
  }
  return JSON.parse(readFileSync(output, 'utf8'));
}

function inventory(files, sync) {
  if (!files.size) return [];
  const dir = mkdtempSync(path.join(tmpdir(), 'punchlist-render-error-'));
  try {
    for (const plugin of plugins) copyFileSync(path.join('scripts/grit', plugin), path.join(dir, plugin));
    const config = { plugins: plugins.map((plugin) => `./${plugin}`) };
    writeFileSync(path.join(dir, 'biome.json'), JSON.stringify(config));
    for (const [file, source] of files) {
      const target = path.join(dir, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, source);
    }
    const { diagnostics } = lintScratch(dir, sync);
    const found = diagnostics.filter(({ category }) => category === 'plugin');
    const unexpected = found.find(({ message }) => message.includes(' errored: '));
    if (unexpected) throw new Error(`Could not inventory Biome diagnostics: ${unexpected.message}`);
    return found;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function matchOf({ location: { path: file, start, end } }, files) {
  const rows = files.get(file).split('\n');
  const text = rows.slice(start.line - 1, end.line);
  // Biome columns measure code points, rather than JavaScript's UTF-16 code units.
  return { file, kind: 'render', line: spanText(text, start.column - 1, end.column - 1), number: start.line };
}

function spanText(rows, start, end) {
  return rows.map((row, index) => {
    const from = index === 0 ? start : 0;
    const to = index === rows.length - 1 ? end : undefined;
    return Array.from(row).slice(from, to).join('');
  }).join('\n');
}

function suppressedReads(files, sync) {
  const key = ({ location, message }) => JSON.stringify([location, message]);
  const active = new Set(inventory(files, sync).map(key));
  // Preserve positions while making Biome see reads an inline, range or file suppression hid.
  const unmasked = new Map([...files].map(([file, source]) => [
    file, source.replaceAll('biome-ignore', 'biome_ignore'),
  ]));
  return inventory(unmasked, sync).filter((diagnostic) => !active.has(key(diagnostic)));
}

function markedReads(files, entries, problems, sync) {
  const seen = new Set();
  const found = [];
  const listed = new Map(entries.map((entry) => [keyOf(entry), entry]));
  for (const diagnostic of suppressedReads(files, sync)) {
    const match = matchOf(diagnostic, files);
    const { file, number } = match;
    const line = files.get(file).split('\n')[number - 2];
    const area = Number(marker.exec(line)?.[1]);
    if (diagnostic.message !== rawMessage && diagnostic.message !== legacyMessage) {
      if (Number.isFinite(area)) problems.push(`${file}:${number}: render-error marker hides: ${diagnostic.message}`);
      continue;
    }
    if (diagnostic.message !== rawMessage || listed.get(keyOf(match))?.area !== area) {
      problems.push(`${file}:${number}: unregistered render-error suppression for ${match.line}`);
      continue;
    }
    seen.add(`${file}:${number - 1}`);
    found.push(match);
  }
  for (const [file, source] of files) {
    source.split('\n').forEach((line, i) => {
      if (marker.test(line) && !seen.has(`${file}:${i + 1}`)) {
        problems.push(`${file}:${i + 1}: stale render-error marker`);
      }
    });
  }
  return groupMatches(found);
}

export function renderAllowanceProblems(files, entries, ceiling, sync = spawnSync) {
  const problems = growthProblems(entries, ceiling, []);
  const found = markedReads(files, entries, problems, sync);
  const counts = new Map(found.map((entry) => [keyOf(entry), entry.count]));
  const prior = new Map(ceiling.map((entry) => [keyOf(entry), entry]));
  const seen = new Set();
  for (const entry of entries) {
    const key = keyOf(entry);
    const count = counts.get(key) ?? 0;
    const old = prior.get(key);
    if (seen.has(key) || entry.kind !== 'render' || !Number.isSafeInteger(entry.count) || entry.count < 1) {
      problems.push(`${describe(entry)}: invalid or duplicate render-error entry`);
    }
    if (count !== entry.count) {
      problems.push(`${describe(entry)}: stale or incorrect count (manifest ${entry.count}, source ${count})`);
    }
    if (old?.area !== undefined && old.area !== entry.area) {
      problems.push(`${describe(entry)}: changed area PR`);
    }
    seen.add(key);
  }
  return problems;
}

function initialCeiling(entries, base) {
  const files = new Map();
  for (const { file } of entries) {
    if (files.has(file) || file === owner || !file.startsWith('src/')) continue;
    if (git(process.cwd(), 'ls-tree', '--name-only', base, '--', file).trim() !== file) continue;
    files.set(file, git(process.cwd(), 'show', `${base}:${file}`));
  }
  const reads = inventory(files, spawnSync).filter(({ message }) => message === rawMessage);
  return groupMatches(reads.map((diagnostic) => matchOf(diagnostic, files)));
}

function sourceWithSuppressions() {
  const files = new Map();
  for (const entry of readdirSync('src', { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name).split(path.sep).join('/');
    if (file === owner) continue;
    const source = readFileSync(file, 'utf8');
    if (source.includes('biome-ignore')) files.set(file, source);
  }
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const entries = JSON.parse(readFileSync(manifest, 'utf8'));
  const base = mergeBase();
  const ceiling = base === null ? entries : committedJson(manifest) ?? initialCeiling(entries, seed);
  const problems = renderAllowanceProblems(sourceWithSuppressions(), entries, ceiling);
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exitCode = 1;
  }
}
