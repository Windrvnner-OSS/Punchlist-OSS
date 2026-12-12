# Front end and back end separation: implementation plan

> For agentic workers: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans. Steps
> use checkbox syntax.

**Goal:** `src/ui` only shows state and sends commands; every rule it still holds moves to `src/app` or `src/backend`,
and `src/app` and below run with no browser global, so a CLI can be built later.

**Architecture:** Move, not redesign. Each rule becomes a pure selector or helper in `src/app` (the pattern of
`src/app/settledView.ts`, `qaView.ts`, `findingsView.ts`), tested in `tests/app`; the screen calls it. The baseline
entry is removed with `node scripts/check-pane-of-glass.mjs --lower`.

**Tech Stack:** TypeScript, Preact, Vitest, the repo's check scripts.

**Spec:** [separation-design.md](separation-design.md)

## Global Constraints

- No behavior change; no new feature; no CLI; no `Store` method converted to a command.
- Lines at most 120 characters, one statement per line, new functions about 60 lines, files about 500.
- Tests at deal scale (2,000+ questions, 100+ conflicts) wherever a rule handles a list.
- Branch per task off `main`, one PR each, `Fixes #N` for its sub-issue, under umbrella #1240.
- No attribution, no personal information, no vendor names in anything written to GitHub.
- A moved rule keeps its exact output; the screen keeps display formatting (decision #1384).
- Required checks: `npx tsc -p . --noEmit`, `npx biome lint --diagnostic-level=error .`,
  `npx vitest run <file>`, `npm run check`, `npm run build`, `npm run browser -- --jobs 2`.

## Review Focus

- A selector given an empty list or one entry returns what the screen showed before (no crash, same output).
- The queue position in conflict and resolve screens when the open item is no longer in the queue.
- Selection and cursor when the selected row is filtered out of the list (qa.tsx).
- A hash change from another window while the Store has no `location` (Node): no throw.
- Peer updates publish once per batch. Editors see each batch and the read-only Findings list can share a frame (#359).

## Tasks

### Task 1: A Store with no browser globals (PR 1)

**Files:** modify `src/app/store.ts:278,285,1992,2086`, `src/shell/common.tsx`, `src/shell/main.tsx`,
`src/shell/desktop.tsx`, `src/ui/editField.tsx:422`, `docs/architecture.md:26,49`; create `src/app/commands/all.ts`;
test `tests/app/storeHeadless.test.ts`.

**Interfaces:**
- Produces: `COMMANDS` exported from `src/app/commands/all.ts`, the one list; the Store defaults to it.
- Produces: `Store.onNavigate(listener: (hash: string) => void): () => void` and
  `Store.onConnected(listener: () => void): () => void`; `Store` takes an injected `schedule(fn: () => void): () => void`
  (default `setTimeout(fn, 16)`) in place of `requestAnimationFrame`; the shell passes `requestAnimationFrame`.

- [ ] Write `storeHeadless.test.ts` with the `// @vitest-environment node` header (as `tests/desktop/bridge.test.ts`; the
  default is jsdom). It builds the Store as that test does and reaches `tookCopy` and `netUp` through the public paths
  that call them (a copy taken after a deleted deal; the network probe coming back). `tookCopy` moves a selected question by `ids` and notifies `onNavigate` with
  `movedHash(...)`; `netUp` notifies `onConnected` once; two peer changes in one tick render listeners once.
- [ ] Run it; expect FAIL.
- [ ] Implement the three seams in `store.ts`; the shell subscribes: `onNavigate` sets `location.hash`, `onConnected`
  dispatches `CONNECTED` on `window`; `editField.tsx:422` keeps listening to that event.
- [ ] Add `tests/app/noBrowserGlobals.test.ts`: fails if a file in `src/app`, `src/backend`, `src/domain` or `src/ports`
  reads `window.`, `document.`, `location.`, `navigator.`, `localStorage` or `requestAnimationFrame` (the guard that keeps
  the goal true; `citedEditorText.ts` DOM types are named in the test as the one exception).
- [ ] Move the `COMMANDS` list to `src/app/commands/all.ts`; the shell imports it; update docs/architecture.md.
- [ ] Run `npx vitest run tests/app tests/desktop/bridge.test.ts`; then the full check; expect PASS.
- [ ] Commit (one per seam, about 100 lines each).

### Task 2: Business state out of screens (PR 2)

Audit first: for `placeKept.tsx` `waiting`, `nav.ts` `pending`, `closeSettled.tsx` `unchecked`, `nav.ts` `focusAfter`
and `beforeFinding`, write one line per item in the PR: business state (moved) or screen state kept by #1384 (left).
`waiting` and `pending` are the candidates; the rest are expected to stay.

**Files:** `src/ui/placeKept.tsx:17`, `src/ui/nav.ts:10`, a new `src/app/` holder, tests in `tests/app`.
- [ ] Test: a second ask for the same deal closes the first with `null`; a closed dialog resolves its ask once.
- [ ] Run, expect FAIL; move the map into `src/app`, the screen reads it through the Store; run, expect PASS; commit.

### Task 3: Tracked rule lines, one PR per file group (PRs 3 to 9)

Each row: move the listed lines to a named selector in the stated `src/app` file, test it, remove the baseline entry.

| PR | Issues | Screen | Target in `src/app` |
|---|---|---|---|
| 3 | #1396 | qa.tsx (12 lines) | `qaView.ts`: `selectedRowId(list, sel, cursor)`, `changedColumnNames(changed, column, shown)`, `optionsOn(options)` |
| 4 | #1395 | conflict.tsx (7) | `conflictView.ts` |
| 5 | #1385, #1404 | resolve.tsx (2) | `conflictView.ts` (queue position shared with conflict.tsx) |
| 6 | #1394, #1398, #1406 | checklist.tsx, filterMenu.tsx, transfer.tsx | `checklistView.ts` |
| 7 | #1399, #1400 | overview.tsx, pastList.tsx | `dealView.ts` |
| 8 | #1401, #1397, #1409, #1410 | pickList.tsx, deleted.tsx, composerParts.tsx, firmChecklistRead.tsx | `deletedView.ts`, `capabilities.ts`, `qaImport.ts` |
| 9 | #1402, #1403, #1405 | qaImportForm.tsx, relink.tsx, search.tsx | `qaImport.ts`, `relink.ts`, `search.ts` |
| 10 | #1408 | nav.ts hashchange listener | with Task 2's holder |

qa.tsx's 12 lines map: selection (`at`, `selAt`) to `selectedRowId`; the changed-column lines (`before`, `names`, the
`ui-kept` count) to `changedColumnNames`; the options lines (`can`, `off`) to `optionsOn`.

Per PR, steps: write the selector test with the pre-move screen output as expected values (scale: 2,000 questions or
100 conflicts where it takes a list); run, expect FAIL; implement `name(args): Result` in the target file; point the
screen at it; run the screen's browser suite; `node scripts/check-pane-of-glass.mjs --lower`; commit.

### Task 4: Timer and clock lines, #1407 (PR 11)

docs/development.md: a decision never covers a `timer` entry, so all 16 lines move (the 2 `date` lines in
connection.tsx too). Approach: the Store owns time. `Store.after(ms, fn): () => void`, `Store.repeat(ms, fn):
() => void` and `Store.now(): number` live in `src/app` (timers built on the Task 1 scheduler), tested with fake
timers in Node; screens call them and keep only the DOM work. Owners: hover delay (queueStrip), debounce (pdfPage),
composition end (editField), clock ticks (connection, hooks, research), animation delays (docName, tip, homeExamples),
`qa:fit` (qa). Each is a separate commit; behavior and delays are unchanged.

### Task 5: Audit sweep (PR 12 on)

**Inventory (acceptance criterion):** run `node scripts/check-pane-of-glass.mjs --list`, then grep `src/ui` for
`.sort(`, `.filter(`, `.map(`, `.find(`, `.some(`, `.every(`, `.split(`, `.slice(`, `location.hash`, `addEventListener` and
`setTimeout`; every hit is classified in the PR as rule (moved) or display/DOM (kept by #1384). The hash writes in
addDeal, dialogs, findings, answerCards and conversation are included, using the `navigate` pattern.

**Files:** a list in the PR of every rule found in `src/ui` the check cannot see (`.sort(`, `.filter(`, `.map(`
choosing items, key building as in `drafts.tsx:15-17`, counting, grouping, retries). Each is moved as in Task 3, or
named as display formatting kept by #1384. Formatting is not moved.

- [ ] Fresh-context audit with the check's blind-spot list (`scripts/check-pane-of-glass.mjs` limits).
- [ ] One PR per file group, same steps as Task 3.

### Task 6: Close out

- [ ] Baseline holds only #1384 lines; `check-open-issues` passes; umbrella #1240 sub-issues listed as plain bullets.
- [ ] docs/architecture.md matches the code (Store seams, `COMMANDS` location).

## Self-review

Spec coverage: goals 1 (Tasks 3, 4), 2 (Task 5), 3 (Task 2), 4 (Task 1); non-goals respected. Lines kept by #1384 are
untouched. Task 2 criterion: a map or holder that decides what a later answer does is business state; checkbox or
focus state is screen state. Startup wiring (`startKeptText`, `IndexedKeptImports`) stays in the shell; a CLI wires its
own. No change to CLAUDE.md, AGENTS.md or docs/development.md is needed unless a rule changes.
