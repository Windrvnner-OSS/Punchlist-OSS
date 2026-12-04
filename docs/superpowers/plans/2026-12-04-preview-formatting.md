# Document and Spreadsheet Source Data Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans to execute
> this plan task by task after implementation is authorized. Checkboxes track implementation.

**Goal** — Expose source PDF files and exact spreadsheet display text with supported formatting to the same-PC CLI.

**Architecture** — Add two document-service reads and register them in the hosted catalog. Reuse the existing PDF
conversion and pair LibreOffice display strings with verified workbook coordinates for spreadsheets.

**Tech stack** — TypeScript, Zod, Node.js, existing ZIP and CSV helpers, LibreOffice, PDF.js, Vitest.

**Spec** — [Document and spreadsheet source data design](../specs/2026-12-04-preview-formatting-design.md).

## Global constraints

- One statement per line, at most 120 characters per line, functions about 60 lines, files about 500 lines.
  For existing large modules, add a thin entry point and place new logic in the named helper modules.
- Keep the existing viewer, page contract and conversation paths intact. No dependencies or model calls.
- Follow #1735 and #1739. Record the #1766 decision before product implementation.
- App actions own input descriptions and deal checks. The backend owns file resolution, parsing and paging.
- The hosted registration, discovery, dispatch and action-list updates for both actions are in Task 6.

## File map

| Files | Responsibility |
| --- | --- |
| `src/backend/xlsxParts.ts`, `src/backend/xlsxEdit.ts` | Share workbook relationships and the style table |
| `src/backend/convert.ts`, `src/backend/xlsxPreview.ts`, `src/backend/xlsxPreviewStyles.ts` | Display export, re-export and formatting |
| `src/ports/sheetRead.ts`, `src/ports/index.ts`, `src/adapters/mocks.ts` | Read contracts and mock stubs |
| `src/backend/sheetRead.ts`, `src/backend/documents.ts` | Verify, open and select spreadsheet data |
| `src/backend/documentFile.ts`, `src/backend/documents.ts` | Return paged document files and retain converted copies |
| `src/app/actions/readSheet.ts`, `src/app/actions/readDocumentFile.ts` | Describe inputs, check deal and forward reads |
| `src/app/actions/all.ts`, `src/app/catalogPolicy.ts`, `docs/architecture.md` | Register and document both actions |
| `tests/desktop/dispatchCatalog.ts`, `tests/app/refusals.test.ts`, `tests/app/commandDescriptions.test.ts` | Shared catalog contracts |

## Review focus

- Hidden tracks and leading blanks can shift an apparently valid display grid. Prove coordinates in Task 1.
- A number-looking string and a stored number may display identically. Prove type and alignment in Task 2.
- A merge anchor can sit outside the requested page. Prove it is returned in Task 3.
- A stale locator can conceal a same-size rewrite. Prove the hash check and retry in Task 4.
- A returned PDF path can disappear during other document activity. Exercise eviction and cleanup in Task 5.
- Catalog membership can pass while hosted discovery refuses the action. Exercise the public path in Task 6.

### Task 1 — Gate display coordinates and measure repeated reads

**Files** — Create `tests/backend/sheetDisplayCoordinates.test.ts` and
`tests/backend/fixtures/SheetDisplayCoordinates.xlsx`. Modify `src/backend/convert.ts` only for the gated fallback.

- [ ] First test, `keeps display CSV on source coordinates`. Use the real `libreOfficeConverter().sheets(file, true)`.
  Independently extract coordinates from fixture worksheet XML using existing `readZip` and `partText`.
  Give the fixture leading empty rows 1–2 and columns A–B, hidden row 4 and column D, a merge E5:F6,
  distinct sentinels in C3, D3, C4, E5 and G7, and a number formatted to display `1,234.50` in G7.
  Compare every nonempty output position with the XML-keyed expected text map. Check leading blanks,
  the merge anchor, all covered coordinates and sentinels on both sides of hidden tracks.
- [ ] Run `npx vitest run tests/backend/sheetDisplayCoordinates.test.ts` with real LibreOffice. A skip is not
  a gate result. Record pass or exact coordinate mismatch. This characterization test can pass on existing code.
- [ ] If it fails, add a failing test against
  `Converter.previewCellText?(file: string, sheet: string): Promise<DisplayCell[]>` in `src/backend/convert.ts`.
  Use the `DisplayCell` contract in Task 2. In the existing serialized
  LibreOffice job, export tabular records with absolute coordinates from the selected Calc sheet, including hidden
  cells, using its formatted strings. Quote and parse the record text with the existing CSV conventions.
  Assert coordinate parity on the full fixture and character-for-character parity against the existing display CSV
  for uniquely identifiable values, including formats, formulas, quoted newlines and edge spaces.
  If the coordinate export cannot preserve display text, stop at the gate with the mismatches.
- [ ] Rerun the gate and `tests/backend/convertWait.test.ts`. Proceed only with a proven join.
- [ ] Time multiple sequential range requests' underlying real LibreOffice display reads on the same representative
  workbook, including the first read and subsequent rereads. Record the fixture dimensions, range sequence, command,
  LibreOffice version, machine, elapsed times and whether the observed reread latency warrants retaining data.
  If the coordinate export is required, measure that path. Leave Task 4 uncached without measurement showing
  that rereading affects paging. There is no cache in the baseline plan.

### Task 2 — Native workbook formatting and older-format re-export

**Files** — Create `src/ports/sheetRead.ts`, `src/backend/xlsxParts.ts`, `src/backend/xlsxPreview.ts`,
`src/backend/xlsxPreviewStyles.ts`, `tests/backend/xlsxPreview.test.ts` and fixtures
`tests/backend/fixtures/SheetFormatting.xlsx`, `tests/backend/fixtures/SheetFormatting.xls` and
`tests/backend/fixtures/SheetFormatting.ods`.
Modify `src/backend/xlsxEdit.ts` and `src/backend/convert.ts`.

**Interfaces** — Define these serializable types in `src/ports/sheetRead.ts`.

```ts
type SheetRange = { first: number; last: number }
type SheetRectangle = { rows: SheetRange; columns: SheetRange }
type SheetPreviewOptions = { sheet?: string; loc?: string; rows?: SheetRange; columns?: SheetRange }
type SheetCellType = 'blank' | 'string' | 'number' | 'date' | 'boolean' | 'error'
type DisplayCell = { row: number; column: number; text: string }
interface SheetCell {
  row: number
  column: number
  text: string
  style: number
  type: SheetCellType
  hidden?: true
}
type SheetTrackSize = SheetRange & { size: number }
type SheetTrackStyle = SheetRange & { style: number }
type SheetBorder = { style: string; color?: string }
interface SheetStyle {
  horizontal?: string
  vertical?: string
  indent?: number
  wrap?: boolean
  font?: {
    family?: string
    size?: number
    bold?: boolean
    italic?: boolean
    underline?: string
    strike?: boolean
    color?: string
  }
  fill?: { pattern: string; foreground: string; background?: string }
  borders?: Partial<Record<'top' | 'right' | 'bottom' | 'left', SheetBorder>>
}
interface SheetLayout {
  sheetNames: string[]
  sheet: string
  rowCount: number
  columnCount: number
  styles: SheetStyle[]
  defaultFont?: { family?: string; size?: number }
  defaultRowHeight?: number
  defaultColumnWidth?: number
  rowStyles: SheetTrackStyle[]
  columnStyles: SheetTrackStyle[]
  rowHeights: SheetTrackSize[]
  columnWidths: SheetTrackSize[]
  hiddenRows: SheetRange[]
  hiddenColumns: SheetRange[]
  merges: SheetRectangle[]
}
interface SheetReadResult extends SheetLayout {
  rectangle: SheetRectangle | null
  cells: SheetCell[]
  mergeAnchors: SheetCell[]
  cited?: SheetCell
}
```

- [ ] Add `reads file styles and types independently of display text` and `re-exports legacy workbooks`.
  In the native fixture assert number-looking string vs number, date, boolean, error, explicit alignment,
  vertical, indent, wrap, all font fields, solid and patterned fills, four distinct borders, default and
  custom track sizes, hidden tracks, merges and a styled blank. Verify absent defaults stay absent. Assert both
  pattern fill colors and sparse default styles for a cell-less row, a cell-less column span, and a column with
  an unstyled stored cell inside the requested rectangle.
  Assert exact sheet names `Quarter 1` and `Owner's "Notes"` and an empty worksheet. For real .xls and .ods,
  assert the known text and supported styles as stored in the returned .xlsx. Exercise .xlsb using
  `tests/fixtures/two-sheets.xlsb` through the same converter.
- [ ] Run `npx vitest run tests/backend/xlsxPreview.test.ts`. Expect the new reader and converter calls to fail.
- [ ] Extract `rels(zip: ZipPackage, part: string): Map<string, { type: string; target: string }>`,
  `workbookSheetPart(zip: ZipPackage, sheet: string): string`, and their attribute/name helpers into `xlsxParts.ts`.
  Expose `sheetNames(zip: ZipPackage): string[]` using workbook relationship order as listed in workbook XML.
  Move the style-table parsing in `src/backend/xlsxEdit.ts:123-141` into `xlsxParts.ts` as
  `readCellFormats(zip: ZipPackage): { customFormats: Map<number, string>; cellXfs: string[] }`, preserving
  the editor's format resolution and using the same ordered XF records, including alignment children, in the preview. Keep editor matching and
  package writes intact. Reuse `readZip` and `partText` with existing safety limits.
- [ ] Add `readWorkbookSheet(bytes: Uint8Array, sheet: string): WorkbookSheet` in `xlsxPreview.ts`.
  Define `WorkbookSheet = { layout: SheetLayout; cells: SheetCell[] }`; at this stage cells carry metadata and
  empty display strings. Add `joinDisplayText(workbook: WorkbookSheet, display: DisplayCell[]): WorkbookSheet`.
  Adapt a passing CSV grid to `DisplayCell[]` without shifting coordinates. Read OOXML style inheritance,
  row and column defaults, type markers and number formats.
  Resolve theme, indexed and explicit colors from the workbook, including tint where present.
  Add `readWorkbookStyles(zip: ZipPackage): WorkbookStyles` in `xlsxPreviewStyles.ts`, returning
  `{ styles: SheetStyle[]; isDate(style: number): boolean }` using the shared cell formats. Read
  `defaultRowHeight` and `defaultColWidth` from worksheet XML and omit missing defaults.
- [ ] Add `Converter.previewWorkbook?(file: string): Promise<Uint8Array>` using the existing serialized
  LibreOffice runner, temporary input copy, and the existing .xlsx export filter. Clean up on failure.
  Stage the returned bytes for the display read so text and coordinates share one revision.
- [ ] Run `npx vitest run tests/backend/xlsxPreview.test.ts` and then
  `npx vitest run tests/backend/xlsxSheetName.test.ts tests/backend/xlsxUnzipGuard.test.ts`.
  Split the targeted command by file if needed. Run `npx vitest run tests/backend` for existing workbook edit tests.

### Task 3 — Select the requested rectangle and validate citations

**Files** — Create `src/backend/sheetRead.ts` and `tests/backend/sheetReadPaging.test.ts`.

**Interfaces** — `readCsvSheet(bytes: Uint8Array): WorkbookSheet` and
`selectSheetRectangle(data: WorkbookSheet, options: SheetPreviewOptions): Result<SheetReadResult>`.

- [ ] Write `returns the exact rectangle or the whole sparse sheet`. Use A1 and XFD1048576 as sparse extremes.
  Assert the full extent and both cells without ranges, exact absolute coordinates for row-only, column-only and
  two-axis requests, and a separately returned merge anchor outside the requested rectangle. Assert a null rectangle
  for the empty sheet and typed `invalid` for reversed or out-of-extent ranges.
- [ ] Write `validates cell citations independently of the rectangle`. Assert a hidden populated cell returns its
  original text and `hidden: true`, an in-extent blank returns `type: 'blank'` and `text: ''`, and a sheet-only
  citation, a range citation, row zero or an out-of-extent cell returns `invalid`. Test a quoted worksheet name
  with a doubled apostrophe, an absolute address with the citation suffix, and a conflicting explicit sheet.
- [ ] Write `preserves CSV display text`. Check numeric-looking text stays a string, both default size fields
  are absent, and the existing decoder and parser preserve quoted multiline text with BOM and CRLF input.
- [ ] Run `npx vitest run tests/backend/sheetReadPaging.test.ts`. Expect missing reader and selector failures.
- [ ] Reuse `decodeText` from `src/domain/textEncoding.ts` and `parseCsv` and `cellPlace` from `src/domain/sheets.ts`.
  Strip the existing ` · ` suffix as `ReadCitedPage` does. Convert citation coordinates to one-based values.
  Qualify a bare address with the selected sheet and decode doubled
  apostrophes in quoted sheet names on the new path. Resolve exact names first and use the existing
  case-insensitive citation lookup for canonical comparison. Validate against the sheet extent before creating a
  cited blank. Filter sparse cells and intersecting merges without sizing the serialized payload.
- [ ] Rerun the paging tests. Expect pass without allocating the maximum worksheet's area.

### Task 4 — Verify source bytes and open the selected sheet

**Files** — Modify `src/ports/index.ts`, `src/backend/documents.ts`, `src/backend/sheetRead.ts` and
`src/adapters/mocks.ts`. Create `tests/backend/documentSheetRead.test.ts`.

**Interfaces** — `DocumentService.readSheet(dealId: string, ref: DocumentRef, options: SheetPreviewOptions):
Promise<Result<SheetReadResult>>`. The backend exposes
`openSheet(bytes: Uint8Array, name: string, options: SheetPreviewOptions, converter?: Converter):
Promise<Result<WorkbookSheet>>`. The mock returns a typed unavailable result.

- [ ] Write `reads complete sheets and caller-selected ranges`. Use a 2,048-row workbook ending at AA2048
  and an 85,000 × 20 CSV with exact strings at D70000 and T85000. Assert whole-sheet coverage without ranges.
  Request adjacent row and column ranges and assert their union matches the full result. Check sheet selection
  by file order, exact name and citation, plus typed refusal for a missing sheet.
- [ ] Write `refuses changed bytes even when the locator still resolves the indexed revision`. Read once,
  replace with different same-length bytes, and hold the locator's answer fixed for the original record.
  Assert the second read refuses the changed bytes. Restore the original bytes and assert a retry succeeds.
- [ ] Run `npx vitest run tests/backend/documentSheetRead.test.ts`. Expect missing method failures.
- [ ] Use the existing deal record lookup, `locate` and `hashBytes`. Verify the actual bytes on every
  call, then parse or convert those same bytes from private staging using the display path proven in Task 1.
  If Task 1 documents a measured reason to cache, retain one most recent successful parsed sheet keyed by
  verified full hash and canonical sheet name. Verify bytes before checking the key and test replacement
  by a different sheet or revision. Failed loads stay retryable.
- [ ] Rerun the test. Temporarily remove the explicit hash check, run the changed-bytes test and require it
  to fail. Restore the check, rerun the file and run `npx tsc -p . --noEmit`.

The 85,000 × 20 CSV fixture has 85,000 populated cells. On Linux x64 (Intel Xeon 2.10 GHz, Node 22.23.5),
`npx vitest run tests/backend/documentSheetRead.test.ts -t "at deal scale" --reporter=verbose` measured
595 ms for the first full read. Sequential rereads took 326 ms for A1:J70000, 392 ms for K1:T70000,
458 ms for A70001:J85000 and 400 ms for K70001:T85000. Each measurement includes verification, parsing
and selection. CSV reads use the text parser directly. The measured paging stays uncached.

### Task 5 — Return the local PDF the document is shown as

**Files** — Modify `src/ports/index.ts`, `src/backend/documents.ts` and `src/adapters/mocks.ts`.
Create `src/backend/documentFile.ts`, `tests/backend/documentFileRead.test.ts` and real
`tests/backend/fixtures/StyledSource.docx` and `tests/backend/fixtures/StyledSource.pptx`.

**Interfaces** — `DocumentFileView = { path: string; pages: number; page: number }` and
`DocumentService.readDocumentFile(dealId: string, ref: DocumentRef, page?: number):
Promise<Result<DocumentFileView>>`. The mock returns a typed unavailable result.

- [ ] Write `returns the original PDF and validates the cited page`. Read the returned path and compare it
  byte-for-byte with the input. Assert page count, page 1 by default, an explicit in-range page, and typed
  refusals for a missing document, unsupported type and invalid page.
- [ ] Write `returns styled converted pages that survive viewer eviction`. Use real Word and PowerPoint
  fixtures with styled source text and a colored region at known positions. Load the returned path with PDF.js,
  assert text and authored placement, and use headless Chrome with the existing PDF.js render API to check
  colors at interior fixture coordinates. Also check visible markup using
  `Tracked.docx`. Exercise concurrent reads of the same converted document, viewer eviction and an indexing
  or analysis discard before reopening the returned path. Assert the action leaves saved document metadata alone.
  Recreate the service for the same work area and verify startup removes the retained copy.
- [ ] Run `npx vitest run tests/backend/documentFileRead.test.ts` with real LibreOffice and the PDF renderer.
  Expect missing method failures.
- [ ] Resolve the existing record and location, use `pdfFor` and share `pdfOf`'s conversion path. Separate
  the existing optional first-conversion record update from PDF acquisition so the new action performs a read.
  Preserve converter mismatch handling and tracked-change rendering. Use `pdfPages` for the actual page count
  and validate the requested one-based page.
- [ ] Original PDFs return the located absolute path. For conversions, publish a complete per-document copy under
  the app-owned work folder before releasing the conversion output. Guard acquisition and copying against
  concurrent `discard`. Reuse and extend the startup work cleanup in `src/backend/documents.ts:335-337`
  to sweep this separate directory, outside indexing's per-deal inbox deletion. Return the retained copy,
  which remains readable through preview eviction and indexing cleanup until the next startup sweep.
- [ ] Rerun the document file tests and `npx tsc -p . --noEmit`.

### Task 6 — Register both actions and verify hosted discovery and dispatch

**Files** — Create `src/app/actions/readSheet.ts`, `src/app/actions/readDocumentFile.ts`,
`tests/app/sourceReadActions.test.ts` and `tests/desktop/sourceReadHosted.test.ts`. Modify
`src/app/actions/all.ts`, `src/app/catalogPolicy.ts`, `tests/desktop/dispatchCatalog.ts`,
`tests/app/refusals.test.ts`, `tests/app/commandDescriptions.test.ts`, and `docs/architecture.md`.

**Interfaces** — Both actions use `defineAction` and `confirms: false`.
`ReadSheet` accepts `{ dealId: string; doc: string; docId: string } & SheetPreviewOptions` and returns
`Result<SheetReadResult>` from its async run. Its description is “Read spreadsheet cells and their file
formatting”. `ReadDocumentFile` takes `{ dealId: string; doc: string; docId: string; page?: number }` and
returns `Result<DocumentFileView>`. Its description is “Read the local PDF for a deal document”.

- [ ] Add tests for schema descriptions, valid forwarding and refusal before service lookup for a missing deal.
  Reuse `tests/desktop/hostConnect.test.ts`'s local host harness. Discover both actions via `src/host/connect.ts`
  and dispatch through the outside catalog context. Assert the exact sheet rectangle and cell text, and open the
  document result's absolute local path to verify PDF bytes, page count and cited page. Include a whole-sheet
  request and a ranged request. Use the same host calls the CLI uses.
- [ ] Run `npx vitest run tests/app/sourceReadActions.test.ts tests/desktop/sourceReadHosted.test.ts`.
  Expect missing action or hosted discovery failures.
- [ ] Describe all Zod fields, including nested range bounds, and reuse the existing deal check. In
  `src/app/actions/all.ts`, import both actions and add both to `ACTIONS`. In `src/app/catalogPolicy.ts` put
  both in the `{ disposition: 'both', reference: 'dealId' }` group (hosted via `hostedPolicy`).
- [ ] In `tests/desktop/dispatchCatalog.ts`, add both to `sharedNames` and keep the catalog and policy exact-set
  assertions exhaustive. In `tests/app/refusals.test.ts`, add a missing-deal row for each action. In
  `tests/app/commandDescriptions.test.ts`, assert both are read actions with the specified description and
  `confirms: false`, and keep the recursive schema and exported-action coverage. Add both to the action list
  in `docs/architecture.md` with their inputs and result summaries.
- [ ] Resolve conflicts by merging `main` after the overlapping 4d changes land. The published 4d diffs
  (#1761 and stacked #1768) overlap in `src/app/catalogPolicy.ts`, `tests/desktop/dispatchCatalog.ts`,
  `tests/app/refusals.test.ts`, `tests/app/commandDescriptions.test.ts` and `docs/architecture.md`.
  Neither diff changes `src/app/actions/all.ts`. Preserve both action registrations and rerun exact-set checks.
- [ ] Run the new action and hosted tests, `tests/app/refusals.test.ts`, `tests/app/commandDescriptions.test.ts`,
  and the existing desktop catalog suite. Verify whole-sheet and ranged results over hosted dispatch.
  Run type-check and lint, and use the repository's required checks and adversarial review before merging.

### Task 7 — Audit source surfaces for the viewer follow-up

- [ ] Build with `npm run build` and run
  `npm run browser -- --jobs 2 reading sourcetext sourceExcerpt transfer-qa transfer-findings checklist`.
- [ ] Walk the surface inventory, run the reproductions and repeat the cap sweep in
  #1790. Report verified discrepancies and unsupported formatting in the PR.
