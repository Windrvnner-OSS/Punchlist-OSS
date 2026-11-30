// Fails when an allowance file grows relative to main: every entry, whether it cites an issue or a decision, may only
// be kept, lowered or removed, and a decision must already be on main's scripts/verified-decisions.json.
// A few unchanged display entries can switch from their original issues to the decision in #1384.
// A pane-of-glass issue entry may move to the new text of an edited line (scripts/allowance-moves.mjs).
// Needs full history (CI's static job has it).
import { existsSync, readFileSync } from 'node:fs';
import { ALLOWANCE_FILES, committedJson, describe, git, keyOf, mergeBase } from './allowance.mjs';
import { movedLines } from './allowance-moves.mjs';
import { scanUi } from './ui-scan.mjs';

const paneOfGlassFile = ALLOWANCE_FILES[0];
const verifiedFile = 'scripts/verified-decisions.json';

const displayDecision = 'Formatting a value for display, and screen-only state such as focus, an open menu, '
  + 'or scroll position, stay in `src/ui` (#1384).';

// Exact original entries reviewed under #1240 and #1398, including the three matches on the research label's line.
const reviewedDisplayEntries = [
  [1245, 1, 'src/ui/docPanel.tsx', 'pattern', 'const isNumber = (cell: string) => /^[\\d.,()%-]+$/.test(cell);'],
  [1376, 3, 'src/ui/research.tsx', 'pattern',
    "const now = (text: string) => text.replace(/^Searched /, 'Searching ')"
    + ".replace(/^Reviewed /, 'Reviewing ').replace(/^Listed /, 'Listing ');"],
  // The menu draws its last, already ordered option under a rule (decisions.md, dropdown order; design.md, Menus).
  [1398, 1, 'src/ui/filterMenu.tsx', 'list', 'const middle = pinLast ? rest.slice(0, -1) : rest;'],
];

// On the branch introducing an allowance, main's own screens are the record of the exceptions that already exist.
function mainScreenMatches(at) {
  const files = git(process.cwd(), 'ls-tree', '-r', '-z', '--name-only', at, '--', 'src/ui').split('\0');
  return scanUi(files.filter(Boolean), (file) => git(process.cwd(), 'show', `${at}:${file}`));
}

// Main's entries for the file, or null when main has no list and nothing limits the file.
function ceilingFor(file, at) {
  const committed = committedJson(file);
  if (Array.isArray(committed)) return committed;
  return file === paneOfGlassFile ? mainScreenMatches(at) : null;
}

// #1384 covers only these historical issue entries at their reviewed counts and original keys.
function reviewedDisplayChange(file, entry, onMain) {
  if (file !== paneOfGlassFile || entry.decision !== displayDecision || entry.count !== onMain.count) return false;
  return reviewedDisplayEntries.some(([issue, count, source, kind, line]) =>
    onMain.issue === issue && entry.count === count
    && entry.file === source && entry.kind === kind && entry.line === line);
}

function swapProblem(file, entry, onMain) {
  if (onMain?.issue === undefined || entry.issue === onMain.issue) return null;
  if (entry.issue === undefined && reviewedDisplayChange(file, entry, onMain)) return null;
  const now = entry.issue === undefined ? 'decision' : `issue ${entry.issue}`;
  return `${describe(entry)}: ${now} replaces main's issue ${onMain.issue}`;
}

function growthProblems(file, entries, ceiling, movedAllowance) {
  const problems = [];
  for (const entry of entries) {
    const onMain = ceiling.find((each) => keyOf(each) === keyOf(entry));
    const allowed = onMain?.count ?? movedAllowance(entry);
    if (entry.count > allowed) {
      problems.push(`${describe(entry)}: count ${entry.count} is above main's ${allowed}`);
    }
    problems.push(...[swapProblem(file, entry, onMain)].filter(Boolean));
  }
  return problems;
}

function decisionProblems(entries, verifiedOnMain) {
  return entries
    .filter((entry) => entry.decision !== undefined && !verifiedOnMain.includes(entry.decision))
    .map((entry) => `${describe(entry)}: decision is not on main's ${verifiedFile}`);
}

function historyProblems(at) {
  const verifiedOnMain = committedJson(verifiedFile) ?? [];
  const problems = [];
  for (const file of ALLOWANCE_FILES.filter(existsSync)) {
    const entries = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(entries)) {
      problems.push(`${file} must be a JSON array of entries.`);
      continue;
    }
    const ceiling = ceilingFor(file, at);
    const movedAllowance = file === paneOfGlassFile ? movedLines(ceiling, at) : () => 0;
    if (ceiling) problems.push(...growthProblems(file, entries, ceiling, movedAllowance));
    problems.push(...decisionProblems(entries, verifiedOnMain));
  }
  return problems;
}

try {
  const at = mergeBase();
  const problems = at === null ? [] : historyProblems(at);
  if (problems.length) console.error(problems.join('\n'));
  if (problems.length) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
