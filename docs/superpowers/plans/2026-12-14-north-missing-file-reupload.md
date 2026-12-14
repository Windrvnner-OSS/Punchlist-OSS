# Re-upload a missing store file Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** A model call whose attached file the service's store no longer holds uploads the file again and runs once more.

**Architecture:** `StoreKeeper` remembers, in a separate in-memory map (never in `Kept`, which is saved to store.json), the `WantedDoc` behind each stored file id, with an old-id to new-id alias and gains
`restore(fileIds)`. A new `withFileRecovery(service, keeper)` intercepts `complete` and `converse` (the only calls the app makes with files); on a
file-not-found answer from a call with `files`, it restores and repeats the call once. `compose.ts` gives the wrapped
service to the AI layer only.

**Tech Stack:** TypeScript, vitest, `tests/backend/northStandIn.ts`, `StandInService`.

**Spec:** docs/superpowers/specs/2026-12-14-north-missing-file-reupload-design.md

## Global Constraints
- Lines at most 120 chars, new functions about 60 lines, one statement per line.
- No error thrown away: the repeat's failure carries the provider's name, model id and exact text (`namedFailure`).
- No change to `src/backend/north.ts` (another pull request edits it).
- Commit messages end `(#411)`.

## Review Focus
- File ids with no remembered document (after a restart): original error raised, not swallowed.
- A second file-missing answer on the repeat: raised, no loop.
- A call with no `files`, or a 404 for a conversation (`gone`): untouched.
- Other PC replaced the copy: `restore` finds the file again by listing, no duplicate upload.
- Two calls lose the same file at once: one upload (keeper's serial queue).

### Task 1: Keeper restores gone files
**Files:** Modify `src/backend/storeKeeper.ts`; Test `tests/backend/storeKeeper.test.ts`
**Interfaces:** Produces `restore(fileIds: string[], model?: string): Promise<Map<string, string>>` (given id to the id
now in the store; ids it cannot restore are absent). In-memory `docsByFile: Map<string, WantedDoc>` and
`renamed: Map<string, string>` set when `ensure` records a use or `restore` uploads.
- [ ] Tests: restore re-uploads a lost file (new id in `svc.files`, `kept` updated, no `free()`, store may exceed
  the limit by one); restore keeps a file another PC re-uploaded (listing finds it, nothing uploaded); a stale old
  id on a later call maps to the current id; ids with no remembered document are absent; a `read()` that throws
  raises the read error with the original file-missing error as `cause`; `sent`, `check`, `confirm` are not called.
- [ ] Implement inside `this.serial`: resolve aliases, snapshot docs before `look()` (it drops gone entries), `look()`,
  upload with the private `upload` helper only for entries still gone, never `free()`.
- [ ] Run, expect PASS; commit.

### Task 2: Recovery wrapper
**Files:** Create `src/backend/fileRecovery.ts`; Test `tests/backend/fileRecovery.test.ts`
**Interfaces:** Consumes `restore`. Produces `withFileRecovery(service: ModelService, keeper: Pick<StoreKeeper,'restore'>): ModelService`
(a `Proxy` as in callLog.ts:140: `complete` and `converse` intercepted with the receiver intact, all else bound to
the target) and `isFileMissing(error: unknown): boolean` (HTTP 404 and `northCode` matching `/FILE/`; 400
FILE_NOT_READY is not matched). It is the only gate: other providers never produce that code.
- [ ] Tests on the North stand-in (the plain `StandInService` throws no status): complete and converse recover after
  one re-upload and the repeat carries the new id; a later call with the stale id recovers; no remembered doc raises
  the original error; a second miss raises with provider and model named, one repeat only; no files and `gone` 404
  pass through; works through callLog's Proxy.
- [ ] Implement, passing `input.model` to `restore`; run, expect PASS; commit.

### Task 3: Wire in and document
**Files:** Modify `src/backend/compose.ts` (line 164 `service: withFileRecovery(o.service, keeper)`);
`docs/decisions.md`, `docs/architecture.md` and `docs/requirements.md` where they say a taken-out file is "uploaded
again the next time it is needed"; Test `tests/backend/composeFileRecovery.test.ts`.
- [ ] Decision line: "A file the model service's store lost mid-call is uploaded again from its document and the
  call repeated once; the store may briefly exceed its limit. (#411)"
- [ ] Test through `composeBackend`: evict a stored file between upload and a call; the call succeeds.
- [ ] Run `npx vitest run tests/backend`, `npx tsc -p . --noEmit`, lint; commit.

Also covered: the agent transcript (uploaded straight to the service) is remembered by the wrapper and uploaded
again from its text. An attachment's document renews itself from its saved copy (`WantedDoc.renew`) because its first
read stood on a staged copy that is removed. north.ts keeps its own copy of the `/FILE/` check until PR 2422 lands;
then it imports `isFileMissing` (the same change, sequenced after 2422 because it rewrites that line).

## Prior art (source read)
- LibreChat, MIT license (`LICENSE`), `api/server/services/Files/Code/process.js`, `primeCodeFiles` (about lines
  620-880): a file whose copy in the execution environment is missing or stale is uploaded again from the original
  source (`reuploadFile`, a download stream of the stored file), the fresh storage reference replaces the stale one for
  this call and in the stored record, and a failed re-upload is counted and reported. It checks before the call, not
  after a failure. Ours also reacts after a failure (the store can change between check and call), keeps the new id
  for later calls (`renamed`), and does the upload through the existing keeper queue.
- Open WebUI, Open WebUI License (BSD-3-based, branding clause; `LICENSE`), `backend/open_webui/routers/files.py`: keeps
  uploaded files in its own storage with no provider-side limited store, so a missing file is a plain 404 and has no
  re-upload path. No equivalent to follow; nothing contradicts this design.
