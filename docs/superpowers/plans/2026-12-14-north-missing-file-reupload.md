# Re-upload a missing store file Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** A model call whose attached file the service's store no longer holds uploads the file again and runs once more.

**Architecture:** `StoreKeeper` remembers (in memory) the `WantedDoc` behind each stored file and gains
`restore(fileIds)`. A new `withFileRecovery(service, keeper)` wraps `complete`, `chat` and `converse`; on a
file-not-found answer from a call with `files`, it restores and repeats the call once. `compose.ts` gives the wrapped
service to the AI layer only.

**Tech Stack:** TypeScript, vitest, `tests/backend/northStandIn.ts`, `StandInService`.

**Spec:** docs/superpowers/specs/2026-12-14-north-missing-file-reupload-design.md

## Global Constraints
- Lines at most 120 chars, new functions about 60 lines, one statement per line.
- No error thrown away: the repeat's failure carries the provider's name, model id and exact text (`namedFailure`).
- No change to `src/backend/north.ts` (another pull request edits it).
- Commit author Windrvnner; no AI trailers; messages end `(#411)`.

## Review Focus
- File ids with no remembered document (after a restart): original error raised, not swallowed.
- A second file-missing answer on the repeat: raised, no loop.
- A call with no `files`, or a 404 for a conversation (`gone`): untouched.
- Other PC replaced the copy: `restore` finds the file again by listing, no duplicate upload.
- Two calls lose the same file at once: one upload (keeper's serial queue).

### Task 1: Keeper restores gone files
**Files:** Modify `src/backend/storeKeeper.ts`; Test `tests/backend/storeKeeper.test.ts`
**Interfaces:** Produces `restore(fileIds: string[], model?: string): Promise<Map<string, string>>` (old id to id now
in the store; ids it cannot restore are absent). `Kept` gains `doc?: WantedDoc`, set when `ensure` records a use.
- [ ] Test `restore re-uploads a stored file the service lost`: ensure doc A on `StandInService`, delete its file
  from `svc.files`, `restore([oldId])` returns old→new, new id exists in `svc.files`, `kept` holds the new id.
- [ ] Test `restore keeps a file another PC re-uploaded`: after deleting, upload the same-named file directly;
  `restore` maps to that id and uploads nothing.
- [ ] Test `restore skips ids with no remembered document`: fresh keeper, returns empty map.
- [ ] Run, expect FAIL; implement via `this.serial`: map fileId→doc from `kept`, `look()` (drops gone entries), then
  `ensure([doc])` logic for those whose entry is gone (reuse `ensure`'s body through a private helper, no copy).
- [ ] Run, expect PASS; commit.

### Task 2: Recovery wrapper
**Files:** Create `src/backend/fileRecovery.ts`; Test `tests/backend/fileRecovery.test.ts`
**Interfaces:** Consumes Task 1 `restore`. Produces
`withFileRecovery(service: ModelService, keeper: Pick<StoreKeeper, 'restore'>): ModelService`;
`isFileMissing(error: unknown): boolean` (status 404 and a provider code matching `/FILE/`, the check
`north.ts` uses for `converse`).
- [ ] Tests (North stand-in, `file_ids` listed): chat with a lost file succeeds after one re-upload and the repeat
  carries the new id; `converse` on an existing conversation likewise; no remembered doc → original error;
  second miss → error raised, one repeat only; call without files and a `gone` 404 pass through unchanged.
- [ ] Run, expect FAIL; implement: wrap the three methods with one shared `recover(input, run)` helper; everything
  else delegates (use a `Proxy`-free object spread over the service so optional methods stay optional).
- [ ] Run, expect PASS; commit.

### Task 3: Wire in and document
**Files:** Modify `src/backend/compose.ts` (line 164: `service: withFileRecovery(o.service, keeper)`);
`docs/decisions.md` (one line: "Decision: A file the model service's store lost mid-call is uploaded again from its
document and the call repeated once. (#411)"); Test `tests/backend/composeFileRecovery.test.ts`.
- [ ] Test: through `composeBackend` on the North stand-in, evict a stored file between upload and a call; the call
  succeeds. Run `npx vitest run tests/backend`, `npx tsc -p . --noEmit`, lint; commit.
