// Reviewed allowances may be kept, lowered or removed, but not expanded beyond main.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ALLOWANCE_FILES, committedJson, describe, keyOf, mergeBase } from './allowance.mjs';

const verifiedFile = 'scripts/verified-decisions.json';

/** A moved test keeps only its exact existing allowance, not an allowance for a new assertion. */
function oldEntry(entry, ceiling, exists) {
  const exact = ceiling.find((previous) => keyOf(previous) === keyOf(entry));
  if (exact || entry.kind !== 'skipped') return exact;
  const candidates = ceiling.filter((previous) => !exists(previous.file)
    && path.basename(previous.file) === path.basename(entry.file)
    && keyOf({ ...previous, file: entry.file }) === keyOf(entry));
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function growthProblems(entries, ceiling, verified, exists = existsSync) {
  const problems = [];
  const unclaimed = new Set(ceiling);
  for (const entry of entries) {
    const previous = oldEntry(entry, [...unclaimed], exists);
    if (previous) unclaimed.delete(previous);
    const allowed = previous?.count ?? 0;
    if (entry.count > allowed) problems.push(`${describe(entry)}: count ${entry.count} is above main's ${allowed}`);
    if (previous?.issue !== undefined && entry.issue !== previous.issue) {
      problems.push(`${describe(entry)}: replaces main's issue ${previous.issue}`);
    }
    if (entry.decision !== undefined && !verified.includes(entry.decision)) {
      problems.push(`${describe(entry)}: decision is not on main's ${verifiedFile}`);
    }
  }
  return problems;
}

function historyProblems() {
  if (mergeBase() === null) return [];
  const verified = committedJson(verifiedFile) ?? [];
  return ALLOWANCE_FILES.filter(existsSync).flatMap((file) => {
    const entries = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(entries)) return [`${file} must be a JSON array of entries.`];
    return growthProblems(entries, committedJson(file) ?? [], verified);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const problems = historyProblems();
    if (problems.length) console.error(problems.join('\n'));
    if (problems.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
