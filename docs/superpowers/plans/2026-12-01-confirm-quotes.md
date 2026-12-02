# Confirm Cited Quotes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mark each cited source whose `quote` appears, character for character, in the cited page or cell, and leave every other source unmarked ("cannot confirm").

**Architecture:** A shared pure `findQuote` (src/domain/cite.ts) decides "found". A new `AiDocs.pageText` reads one page's or cell's text from the existing PDF/sheet readers. `fit()` stays pure and synchronous; a new async `confirmQuotes` runs after it at each call site and sets `Source.quoteConfirmed`. Nothing is dropped, edited, hidden or displayed.

**Tech Stack:** TypeScript, pdfjs-dist (already used in src/backend/convert.ts), vitest.

**Spec:** the approved ask: confirm each quoted passage appears in the cited document, exact matching only (no fuzzy step), "not found" meaning "cannot confirm". Reuses `fit()` (src/backend/ai.ts), `pdfLines`/`pdfOf`/`sheetsOf` (convert.ts, documents.ts).

## Global Constraints

- Literal match only: no case folding, no whitespace collapsing, no normalization (file is the source of truth).
- No model call, no score, no cap on what is read; a failed read is retried on the next check, never stored as "no text".
- One statement per line, lines <= 120 chars, new functions <= ~60 lines; no attribution anywhere in the repo.
- Blackline sources (`reading: true`) are not checked. A source with no quote is not checked.
- Not shown in the UI, and an unconfirmed Satisfied item is not sent back (not requested).

## Review Focus

- A quote spanning a PDF line break is `cannot confirm` (page text keeps "\n"); pinned by a test so the consequence is explicit.
- A quote found only on a different page than cited is unconfirmed.
- An unreadable page or locked file leaves the flag absent and is not cached.
- `once` merge (ai.ts fit) that adopts a later quote is checked after the merge.
- 2,000 citations over 200 documents read each page once (cache), not once per citation.

---

### Task 1: `findQuote`

**Files:** Modify `src/domain/cite.ts`; Test `tests/domain/cite.test.ts`

**Produces:** `export const findQuote = (pageText: string, quote: string): boolean`

- [ ] Write failing tests: found literal; not found on case difference; not found on whitespace difference ("a  b" vs "a b"); empty and whitespace-only quote returns false; quote longer than the page returns false.
- [ ] Run `npx vitest run tests/domain/cite.test.ts`; expect FAIL (not defined).
- [ ] Implement as `quote.trim() !== '' && pageText.includes(quote)`; comment that the quote-marking feature shares it.
- [ ] Run tests; expect PASS. Commit "Share one exact quote match (#<issue>)".

### Task 2: per-page PDF text

**Files:** Modify `src/backend/convert.ts` (`pdfLines`, ~line 540); Test `tests/backend/pdfPageTexts.test.ts`

**Produces:** `export async function pdfPageTexts(bytes: Uint8Array): Promise<string[]>`, one entry per page, each page's items as `pdfLines` joins them today (`str` plus "\n" at `hasEOL`). `pdfLines` becomes `(await pdfPageTexts(bytes)).join('\n')` (same output).

- [ ] Failing test: build a 3-page PDF with the repo's existing test PDF helper (grep tests for `pdfLook` use), assert 3 entries, page 2 text is page 2's words, and `pdfLines` output is unchanged against a recorded string.
- [ ] Implement by moving the loop out of `pdfLines`; run test and existing `grep -l pdfLines tests -r` tests; PASS. Commit.

### Task 3: `AiDocs.pageText`

**Files:** Modify `src/backend/ai.ts` (`AiDocs`, ~line 115), `src/backend/documents.ts`, `src/backend/compose.ts:125`; Test `tests/backend/pageText.test.ts`

**Produces:** `pageText?(dealId: string, docId: string, loc: string): Promise<string | null>`; `loc` is the `Source.loc` ("p. 12" or "Sheet!C14"). Returns null when the page or cell cannot be read now.

- [ ] Failing tests: a PDF's page 2 text; a Word file via its converted PDF (skip when LibreOffice is missing, as sibling tests do); a spreadsheet cell's text (`Sheet!C14`, `$` and case tolerated as `fit` keys do); a corrupt file returns null and a later call after repair returns the text (null not cached).
- [ ] Implement beside `page:` in documents.ts using `pdfOf` + `pdfPageTexts` and `sheetsOf`; keep the parsed page arrays of the last `control.limits.openPdfsKept` documents (reuse that constant; evict oldest first; a null is never kept). Reuse `sheetPart` (documents.ts:256) to resolve `Sheet!C14` cells from `sheetsOf(at, true)`; the cell text is as the file shows it, so a raw value the model saw may not match (an exact-match consequence). Wire into the `docs:` object in compose.ts.
- [ ] Run; PASS. Commit.

### Task 4: `quoteConfirmed` and `confirmQuotes`

**Files:** Modify `src/domain/model.ts` (`Source`, line 55); Create `src/backend/quoteCheck.ts`; Test `tests/backend/quoteCheck.test.ts`

**Produces:** `Source.quoteConfirmed: z.literal(true).optional()`; `export async function confirmQuotes(sources: Source[], dealId: string, pageText: AiDocs['pageText']): Promise<Source[]>` returning copies; sets `quoteConfirmed: true` only when quote present, not `reading`, text non-null and `findQuote` true. Uses `source.dealId ?? dealId`. Runs per page concurrently-bounded by distinct (docId, loc) so a page is read once.

- [ ] Failing tests: found, not found, no quote, blackline, null text, wrong page, no `pageText` port (all unflagged); at scale, 2,000 sources over 200 docs with 10% invented quotes: exactly the real ones flagged and `pageText` called once per distinct page.
- [ ] Implement; run; PASS. Commit. Update the `Source` doc comment ("stored untouched and not displayed" stays true).

### Task 5: carry the flag through the checklist store

**Files:** Modify `src/backend/ai.ts` (`CheckLine.where` line 338, writer ~3479, reader ~4233), `src/ports/index.ts` (`ChecklistRow.sources`, line 340); Test `tests/backend/quoteConfirmed.test.ts`

- [ ] Failing test: a first pass whose cited quote is on the page, then `ai.checklist(dealId)`: `sources[0].quoteConfirmed === true`; an invented quote gives no flag; the item stays Satisfied either way.
- [ ] Add `quoteConfirmed?: true` to the `where` entry and the row's `sources`, and copy it in the writer and reader. Run; PASS. Commit.

### Task 6: apply at every `fit` site

**Files:** Modify `src/backend/ai.ts` (sites ~2234, 2249, 2462, 2521, 2658), `src/backend/agentKit.ts` (add `confirm(sources, dealId)` to the kit; wired at ai.ts:1329), `agent.ts:376`, `agentCheckLoop.ts:216`, `agentFolder.ts:356`, `agentSearch.ts:88`, `reportRead.ts:118,155`; Test `tests/backend/quoteConfirmed.test.ts`

- [ ] Failing end-to-end tests with the stand-in service (`tests/backend/reviewKit.ts`): a first pass whose quote is on the cited page stores `quoteConfirmed`; an invented quote stores the source unflagged and the item result is unchanged; one test per path (checklist, answer, finding, agent search, agent folder, report read).
- [ ] Apply `confirmQuotes` after each `fit(...)` returns (so the `once` merge's adopted quote is what is checked; a first quote that fails is not retried with a later one). Confirm only on newly built sources, never re-confirm stored ones (findings.ts:348 compares sources by `JSON.stringify`). Include `agentKit.ts:84` and the wiring at ai.ts:1329.
- [ ] Run `npx vitest run tests/backend`; PASS. Commit per file group (<= ~100 lines each).

### Task 7: docs and Decision (write the Decision line first)

**Files:** Modify `docs/decisions.md` (beside line 180 "A "Satisfied" result should cite a source that opens"), `docs/architecture.md`

- [ ] Add: "A cited quote is confirmed when it appears, character for character, in the cited page's text or cell; any other quote cannot be confirmed (no matching beyond that). Nothing is dropped, changed or shown for it (#<issue>)."
- [ ] Run `npm run check`; fix findings; commit.

### Follow-up PR (separate branch): #43 cause

`ai.ts:2209` `const quick = model === (await models()).fast;` makes the quick look a property of the model id. Make it a caller argument as #43's plan describes (`glance` passes true; `settle` default false), test with one model id for all tiers. Own branch, own review; touches `ai.ts` only. Files overlap this plan's Task 5, so merge in the order: this PR first.
