# Finish the front end and back end separation: design

Step 1 of the roadmap. Reuses umbrella issue #1240 (its 18 open sub-issues are the baseline's issue-linked lines).
No behavior changes: a move, not a redesign.

## Verified state on main (6e494c5)

1. `scripts/pane-of-glass-baseline.json` holds 273 lines. 213 are kept in `src/ui` by decision #1384 (display formatting and
   screen-only state). 60 are tracked by open issues #1385 and #1394-#1410 (counts per issue from the baseline:
   1385:1, 1394:3, 1395:7, 1396:12, 1397:1, 1398:1, 1399:2, 1400:2, 1401:1, 1402:3, 1403:2, 1404:1, 1405:3, 1406:1,
   1407:16, 1408:1, 1409:1, 1410:2). Goal: those 60 reach zero.
2. Logic the check does not flag (to confirm by a fresh audit of `src/ui`, not assumed): `drafts.tsx` builds the
   `${dealId}|${docId}` state key; `docName.tsx` `splitName` and `hooks.ts` `whenText`/`fmtDate` look like display
   formatting, which #1384 keeps in `src/ui`, so they stay unless the audit finds a rule.
3. Module-level state in `src/ui`: `placeKept.tsx` (`waiting`: pending asks with callbacks) and `nav.ts` (`pending`: a
   route patch) may be business state. `closeSettled.tsx` (`unchecked`: checkbox selection), `nav.ts` `focusAfter` and
   `beforeFinding` (back target) look screen-only, which #1384 keeps; the audit decides each, none is moved on a guess.
4. Features run through `Store` methods, not commands: `checkEverything` (Check and Check Again), `setPrefs`,
   `settingsSignIn`, `settingsSharedFolder`, `loadDeal`, `refreshChecklist`. They are already in `src/app`; the UI
   calls them, which CLAUDE.md allows ("sends commands, and calls `src/app` functions").
5. Headless blockers in `src/app`: `store.ts:1992` reads and writes `location.hash`; `store.ts:2086` dispatches a
   `window` event; `store.ts:278,285` use `requestAnimationFrame`. Shell-only startup (`startKeptText`,
   `IndexedKeptImports`) sits outside the Store and the browser adapters need `window`: a later CLI wires its own
   (desktop bridge or backend adapters). Store, `src/backend`, `src/domain`, `src/ports` import nothing from `src/ui`
   or `src/shell`, and the Store already runs under Node in `tests/desktop/bridge.test.ts`. Navigation intent is
   written to `location.hash` from many screens (`conversation.tsx` `navigate` is the existing pattern). The command list (`COMMANDS`) is in `src/app/commands/all.ts`, and the Store owns the lookup built
   from it, so nothing about the commands needs a window.

## Goals

- The 60 tracked lines are moved to `src/app` or `src/backend`, each with a test there; the baseline entries are removed.
- Any rule found by the audit in item 2 is moved the same way.
- Module-level screen state that is business state (pending asks, route intent) moves under the Store.
- `src/app` and below touch no `window`, `document` or `location`; the command list lives in `src/app/commands/all.ts`, outside the shell's
  window code, so a headless entry point can be built later (step 5).

## Non-goals

- No CLI. No new features. No behavior change.
- No conversion of `Store` methods into commands (item 4): they are already below the UI and the rule is met.
- No change to lines kept by #1384, except that no decision covers a `timer` line (docs/development.md): all 16 #1407
  lines move, to a clock and scheduler the Store owns.

## Approaches

A. One PR per file or small group, in file-grouped order (recommended). Reviewable, matches the batch template.
B. One big PR. Rejected: unreviewable, against the readable-code rule.
C. Convert every feature to a command first. Rejected: redesign beyond the ask; no recorded decision requires it.

## Order of PRs

1. Headless seam: remove the three browser-global uses from the Store (hash, event, animation frame: the UI does that
   work through a subscription, the existing `navigate` pattern) and keep the `COMMANDS` list in
   `src/app/commands/all.ts`, with the Store owning the lookup, and update docs/architecture.md in the same PR.
2. Only the module-level state the audit finds is business state (`placeKept.waiting`, `nav.pending` candidates).
3. The 18 sub-issues, grouped by file: qa.tsx, conflict.tsx, timers (#1407), then the single-line ones.
4. Audit sweep of rules only, not formatting: timers, `.sort(`/`.filter(` and the other constructs the check lists as
   its blind spots; every instance found is fixed in the same work.

## CLI

Features stay `Store` methods: they call only services and state, so a later CLI can call them and dispatch commands
with no screen once the blockers in item 5 are gone. Building the CLI is step 5.
