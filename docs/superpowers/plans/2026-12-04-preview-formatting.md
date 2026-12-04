# File Preview Formatting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show source formatting and open a whole scrollable sheet at the cited cell.

**Architecture:** Extend the existing page call and backend cache for parsed sheet data. The app chooses
visible rows and the document stage draws them. Paged documents use the existing PDF.js route.

**Tech Stack:** Node.js 22, TypeScript, Preact, bundled LibreOffice, PDF.js and the existing ZIP reader.

**Spec:** [File preview formatting design](../specs/2026-12-04-preview-formatting-design.md).

## Global constraints

Add no dependency or content cap. Use one statement per line, at most 120 columns, functions about 60 lines
and files about 500 lines. Keep display text and source coordinates. Before changing the UI, mock up the
existing stage in both themes at 1280×736 and 1024×640 and check by script and eye. Use the normal PR review
and required CI gates. Keep existing issue titles. #444 is related.

## File structure

- `src/app/sheetPreview.ts` holds viewport range selection and citation placement, using the existing
  page-loading workflow in `src/app/conversations.ts`. This keeps list and geometry decisions out of the UI.
- `src/ui/sheetGrid.tsx` moves the existing table out of `src/ui/docPanel.tsx` and renders app-prepared rows.
- `src/backend/xlsxParts.ts` extracts existing workbook and sheet relationship resolution for reuse by
  `src/backend/xlsxEdit.ts` and the preview reader. Reuse `src/backend/zipParts.ts`.
- `src/backend/sheetPreview.ts` handles workbook formatting and joins displayed values to source coordinates.
  Reuse the current converter, CSV parser and backend page-cache pattern in existing files.

## Review focus

Task 1 covers a far citation, large payloads, and late range responses after switching sources. Task 2 covers
coordinate drift, including a hidden citation and merges that start above the viewport. Task 3 covers converter
output and import reviews with prepared values.

### Task 1 — Whole-sheet scrolling (PR closes #1764)

**Files:** Modify `src/ports/index.ts`, `src/domain/sheets.ts`, `src/backend/documents.ts`,
`src/backend/pageText.ts`, `src/adapters/mocks.ts`, `src/app/actions/readCitedPage.ts`,
`src/app/conversations.ts`, `src/ui/docPanel.tsx` and `src/styles.css`. Create the app and UI files above.
Update the existing sheet and document tests and add `tests/browser/sheetPreview.spec.mjs`.

**Interface:** Extend `page(dealId, doc, loc, range?: SheetRange): Promise<Result<PageView>>`.
`SheetRange = { first: number; last: number }` uses one-based inclusive source rows. The sheet branch carries
sheet name, source row and column counts, optional cited coordinates, and rows with original row numbers and
display strings. An open returns the cited row or first row with the dimensions. `sheetViewport(page, top, height)`
in the app returns the visible source range and geometry for painting. Keep the PDF result and bridge method name.

- [ ] Record the batch decision (#1766). Add backend tests for opening at AA2048 and reading the first and last
  ranges of an 85,000 × 20 CSV. Assert exact text at D70000 and T85000, including quoted multiline text, and
  assert repeated range calls share one read while the entry is cached. Record response bytes and observed
  open and scroll behavior on the scale fixture. The spec gives the reasoned payload size.
- [ ] Add a browser test that opens at AA2048, checks the mark is in view, scrolls both axes to A1 and back,
  then reopens at the citation. Exercise an 85,000-row native scroll and a late result after switching sources.
- [ ] Run `npx vitest run tests/backend/documents.test.ts tests/domain/sheets.test.ts`, then build and run
  `npm run browser -- --jobs 2 sheetPreview`. Expect the current bounded path to fail the new assertions.
- [ ] Replace the fixed window while preserving sheet selection and citation parsing. Reuse the PDF text
  service's bounded cache helper for parsed preview sheets by content ID, with separate preview entries. Confirm the source hash through the existing locator before using the cache.
  Use the existing page call for ranges and reuse its bridge. Draw visible rows with native scroll and existing
  headings. Ignore late results for a source or range superseded in the app.
- [ ] Repeat the tests and run `npm run build` and
  `npm run browser -- --jobs 2 sheetPreview reading reopen cached`. Expect green checks, responsive scrolling, and access to the first, cited and last cells. Update README, architecture and design for the behavior shipped.
  Commit with `(#1764)` and open the PR with `Fixes #1764`.

### Task 2 — Workbook formatting (PR closes #1763)

**Files:** Create the two backend files above. Extend `src/backend/convert.ts`, `src/backend/documents.ts`,
`src/backend/xlsxEdit.ts`, the sheet branch in `src/ports/index.ts`, and the Task 1 app and UI files.
Reuse `tests/backend/officePrerequisites.ts` and extend the backend document and sheet browser tests.

**Interface:** The sheet page result adds sparse row heights and column widths, hidden rows and columns, merge
rectangles and shared styles indexed by cells. Its row ranges include styled blanks and anchors for intersecting
merges. The app uses the file's row heights and a running row offset to choose the visible range and supplies already positioned rows
and citation marks. Coordinates stay one-based.

- [ ] First write and run the real LibreOffice coordinate gate in `tests/backend/documents.test.ts`.
  Put distinct cell strings on both sides of hidden rows and columns, with leading empty rows and columns and
  a merge. Compare each display string at its CSV offset to its XML address, including the merge anchor and
  empty covered positions. Repeat on the converted package for .xls, .xlsb and .ods. If any join fails, use
  a coordinate-bearing display export read from the converted workbook and rerun the gate before adding styles.
- [ ] Add assertions for every style listed in the spec, stored-type default alignment for numeric-looking text
  and actual numbers, custom row heights, styled blanks, a merge anchored above the viewport and hidden citation
  heading marks with zero hidden content. Confirm CSV stays a plain grid.
- [ ] Run the Task 1 commands and expect formatting assertions to fail on the plain grid.
- [ ] Extract shared workbook relationship resolution. Read original .xlsx/.xlsm formatting and LibreOffice
  .xlsx re-export formatting for .xls/.xlsb/.ods. Join display values and styles using the proven coordinates.
  Remove `isNumber` and `.sheet td.n`. Use the file geometry and the decisions in the spec.
- [ ] Rerun the Task 1 checks and
  `npx vitest run tests/backend/xlsxSheetName.test.ts tests/backend/xlsxUnzipGuard.test.ts tests/backend/qaLogKeptXlsx.test.ts`.
  Expect green checks. Check the four theme/size captures by script and eye. Update architecture and design.
  List unsupported formats and styling behaviors from the spec in the PR. Commit with `(#1763)` and open
  the PR with `Fixes #1763`.

### Task 3 — Audit file-content surfaces (PR closes #1765)

**Files:** Follow the table below. Extend `tests/backend/documents.test.ts`,
`tests/browser/sourcetext.spec.mjs` and the affected import suites. Reuse `tests/browser/sourceDoc.mjs`
and `tests/app/importPreviewAgrees.test.ts`.

- [ ] Execute each reproduction and record observed results in the PR. Follow each entry point from file picker,
  citation or attachment to its final renderer. Add any surfaces found by that trace to the inventory.
- [ ] Use real .docx and .pptx fixtures with known colored styled text and positioned colored regions. Open
  the actual LibreOffice PDF with PDF.js. Assert page or slide and rendered text positions and interior colors
  with a stated pixel tolerance. Test visible tracked-change markup and compare served original PDF bytes
  to the input. The repository identifies pagination differences between converters and the explicit handling
  of tracked changes and file-name fields. Use the converter page layout as the test reference. See `src/backend/documents.ts:340–350`,
  `src/backend/convert.ts:54–56` and `docs/decisions.md:313`.
- [ ] Run the backend document tests, `npm run build`, and
  `npm run browser -- --jobs 2 sheetPreview reading sourcetext sourceExcerpt transfer-qa transfer-findings checklist`.
  Expect passing characterization tests for the existing PDF path. Reuse the stage for verified source-view
  fixes. Record any import-dialog discrepancy in the PR and stop for a decision before changing the dialog.
- [ ] Complete the cap inventory and report model inputs for review. Rerun affected checks and update docs
  for verified behavior. Commit with `(#1765)` and open the PR with `Fixes #1765`.

| Surface and current location | Reproduction | Expected result |
| --- | --- | --- |
| Shared document stage, `src/app/conversations.ts:425–432`, `src/ui/docPanel.tsx:399–455` | Open a styled workbook from a finding, checklist result, Q&A source and Chat citation | Each entry opens the same scrollable sheet and marks the cited place |
| Paged stage and drafts, `src/backend/documents.ts:340–350,1274–1288`, `src/ui/pdfPage.tsx:183` | Open the styled fixtures, an original PDF and a Word draft with redlines | Converted pages show styled regions and markup, and original PDF bytes pass through |
| Quote popover and source excerpt, `src/ui/ref.tsx:24–37`, `src/backend/pageText.ts:74–84` | Hover a stored quote, then open the cited styled cell or page | Popover shows the stored excerpt and opens the formatted source |
| Q&A import and update, `src/app/qaImport.ts:160–179`, `src/ui/qaImportForm.tsx:173–203,268` | Choose a workbook with an ambiguous date and review a merge/update | Mapping and overwrite review predict the import, including the prepared date |
| Checklist spreadsheet mapping and headings, `src/app/checklistImportSession.ts:49–57`, `src/ui/firmChecklistRead.tsx:215–246` | Choose a sheet with a styled heading, merge and multiline item | Mapping retains the heading choice and item text, and a source view if present shows the sheet |
| Checklist text file and paste, `src/backend/spreadsheets.ts:53–57`, `src/ui/firmChecklistRead.tsx:134–158,191–192` | Import a numbered document and paste its text separately | Review shows the parsed items and every omitted-line choice |
| Issues-list import, `src/ui/issuesList.tsx:30,51–62,177–190`, `src/app/issuesList.ts:45` | Import a file with a long issue and a matching finding | Proposed change matches the import and any clipped label is recorded in the audit |
| Unresolved checklist and overview swap, `src/app/actions/unresolved.ts:79`, `src/ui/overview.tsx:83` | Review unresolved items and swap a checklist category with open items | Record-change review shows the proposed operations |
| Search, listing and attachments, `src/app/search.ts:251–259`, `src/app/conversations.ts:377–391,425–432` | Open a document result, a listed document and an attached document with a citation | Each available source opens at its page or sheet location |

**Cap sweep:** Run `rg -n 'slice\(|\b(12|30|40|80)\b|ellipsis|line-clamp|truncat|…' src scripts`.
Trace matches and named limits to their consumers. List every content-cap hit in the PR with its file and
line, reproduction or input, and verdict (shown to a person, sent to a model, or internal). Group parser
offsets, batching without loss and other false positives as internal, with the relevant locations.
Do not change model-input caps in this batch.

| Verified starting hit | Verdict |
| --- | --- |
| `src/domain/sheets.ts:126–133` (12 columns, 17 cited rows, 40 uncited rows) | Shown to a person. Removed in Task 1 |
| `src/domain/sheets.ts:92` (30 rows, 40 columns, 80 characters), through `src/app/transfer.ts:288` and `src/backend/ai.ts:3196` | Sent to a model for layout. Also trace heading validation at `src/backend/ai.ts:3199` |
| `src/app/qaImport.ts:177`, `src/app/checklistImportSession.ts:55` (five-row samples) | Shown to a person in import reviews |
| `src/ui/issuesList.tsx:30,215`, `src/styles.css:409,539` (issue label and filename clipping) | Shown to a person. The filename split preserves its suffix |
| `src/backend/ai.ts:3091,3107` (12-word issue openings across batches) | Sent to a model |
| `src/backend/wordIndex.ts:165` (ranked pages retained for search) | Internal index selection. Trace downstream consumers during the audit |
| `src/domain/sheets.ts:152` (200 rows for sizing), `src/backend/documents.ts:651` (25 records for folder match) | Internal. Neither limits source preview rows |
| `src/backend/convert.ts:536–548` (40-page default for word counting) | Internal. The production caller passes Infinity at `src/backend/documents.ts:701` |
| `src/backend/ai.ts:1530–1541`, `src/backend/fencedPrompts.ts:118–123` (tracked changes after a size refusal) | Sent to a model. The prompt counts the passages left out |
| `src/backend/agentSearch.ts:141,163` (160-character finding and Q&A snippets) | Shown to a person in search progress. Trace whether a file-derived answer enters the snippet |
| `src/app/search.ts:251–259`, `src/ui/search.tsx:262,307` (result limits and label clipping) | Shown to a person. Open the hit to check access to the source |
| `src/domain/importExport.ts:237,265` (spreadsheet export cell-length limit) | Shown to a person in exported cells with a cut notice. Outside preview rendering |
