# Document and spreadsheet source data design

## Scope and recorded calls

Expose original PDF and converted Word and PowerPoint pages, plus spreadsheet display text and supported
formatting, through the same-PC CLI and app catalog. Add hosted read-only actions `ReadDocumentFile` and
`ReadSheet`, backed by separate document-service methods. Keep `PageView`, `DocumentService.page`, the
current viewer, conversation and citation caches, and import dialogs as they are. Record the #1766
decision in `docs/decisions.md` before implementation under #1735 and #1739.
Follow-up issue #1790 covers the rebuilt viewer.

## Approach

The current page path uses LibreOffice's display CSV and crops the grid around the citation. Retain its
display strings and use the workbook package for formatting and coordinates. The new read returns data and
can page in both axes. Extending the current page path would couple the result to the retiring viewer.
Exporting spreadsheets to PDF would lose addressable cells and sheet geometry. Re-exporting native workbook
packages would also substitute translated formatting for the formatting stored in the file.

## Read contract

`ReadSheet` takes `dealId`, `doc`, `docId`, optional `sheet`, `rows`, `columns`, and `loc`. Ranges are
one-based and inclusive. A named sheet must exist. A sheet-bearing citation selects its sheet when no sheet
is supplied, and a conflicting explicit sheet is rejected. Otherwise the default is the first sheet in file
order. Reuse the existing sheet citation syntax and suffix handling. A bare address uses the selected sheet.
A citation is independent of the requested rectangle. A non-cell or out-of-extent citation returns a typed
`invalid` refusal. An in-extent blank returns an empty cell at that coordinate. A hidden citation returns
the cell and `hidden: true` if either its row or column is hidden.

The result includes sheet names, selected sheet, row and column counts, requested rectangle, styles, cells,
optional file defaults, sparse non-default sizes, merges, hidden tracks and sheet-wide sparse row and column
default styles. Counts cover the used and formatted extent. Preserve leading blanks, styled blanks and
absolute coordinates. Each row or column default is an inclusive `{first, last, style}` track indexing
the returned style table, including tracks with no stored cells. Returned cells already carry their
resolved style. For a synthesized citation cell or merge anchor, the style comes from the row default,
then the column default, then style 0.

Include an intersecting merge's anchor separately if it lies outside the rectangle. Each supplied range
uses one-based inclusive positive integers. Return a typed `invalid` refusal for reversed ranges or bounds
past `rowCount` or `columnCount`. An omitted axis covers its full extent, and omitting both axes returns
the whole sheet. An empty sheet has a null rectangle and no cells. Callers page within the returned
`rowCount` and `columnCount`. Store sparse coordinates without allocating the Cartesian product of the sheet extent.

The local socket uses newline-delimited JSON and inherited IPC uses the same JSON values. The checked
host code defines no application-level payload ceiling (`src/host/socketFrames.ts:11,46,90`,
`src/host/catalogPeer.ts:55`, `src/host/main.ts:43,153`).

## Text, formatting and storage

Call. The first test uses real LibreOffice and checks that its existing display CSV lines up cell for cell
with worksheet XML on a fixture with leading empty rows and columns, hidden rows and columns, and merged cells.
If it fails, record the coordinate discrepancy and use a coordinate-bearing LibreOffice display export keyed
by original row and column. Gate that export against the same fixtures and against existing display CSV strings.
Proceed with the style join only after one of these tests proves alignment and text fidelity.

Call. For .xlsx and .xlsm, read formatting from the original parts via `xlsxParts.ts` and `xlsxPreview.ts`.
Extract package and relationship helpers and the existing `numFmt` and `cellXfs` reader from
`xlsxEdit.ts` into `xlsxParts.ts`. Both consumers use that style table.
For .xls, .xlsb and .ods, `Converter.previewWorkbook` re-exports to .xlsx. Formatting comes from that
re-export and can differ from the original. Read display text and coordinates from the same re-export
revision.

For workbooks that LibreOffice did not write, the returned display text reflects its own recalculation behavior.
For .csv use the existing decoder and parser. CSV cells carry no formatting or source type, and the read
returns their text as plain strings.

Call. Keep explicit horizontal and vertical alignment, indent, wrap, font family and size, bold, italic,
underline, strike, font color, solid fills, foreground and background colors for pattern fills,
and all four border sides.
Resolve workbook styles and color references from the file. Theme colors require the workbook theme part,
which Excel always writes. Store cell type from the XML cell's `t` and its style.
The default horizontal alignment is right for numbers and dates, left for strings and blanks, and centered
for booleans and errors. Preserve explicit alignment values in the style table for the caller. Read row
heights in points and column widths in workbook character units. Return the workbook default font when
present. Read `defaultRowHeight` and
`defaultColWidth` from the file. Omit either field when absent, including both for CSV.

Call. Gradient fills, rotation, reading order, shrink-to-fit, diagonal borders, rich text runs, conditional
formats, drawings and text overflow into empty neighbors are outside this slice. List these in the PR.

Verify the bytes against the recorded full content hash on every read. Parse or convert those verified
bytes. Start without a parsed-sheet cache. Task 1 records real LibreOffice paging measurements before
a cache can be added. If the measured rereads justify retention, retain only the most recent successful
parsed sheet keyed by verified content hash and canonical sheet name. A regression test changes bytes
without changing the locator's answer and fails when the explicit hash check is removed.

## Paged documents

`ReadDocumentFile` takes `dealId`, `doc`, `docId`, and optional one-based integer `page` (default 1).
Return `{ path: string; pages: number; page: number }`. Resolve the deal and indexed document using
the existing lookup and locator. Invalid pages and unsupported document types receive typed refusals.
Use `pdfOf` and `pdfFor` for the same PDF the viewer uses, including the converter mismatch refusal.
The read returns page count from the PDF and leaves saved deal records alone. PDF sources return their
original local path and bytes. Converted files are exposed as a per-document copy in app-owned work
storage that survives preview eviction and indexing cleanup. Its lifetime ends at the next startup
sweep of that work area. The same-PC caller opens the returned path directly.

Both actions are listed and dispatched through the hosted catalog as `both` with reference `dealId`.
Real .docx and .pptx fixtures verify rendered style and placement. Verify tracked-change markup, byte-for-byte
PDF passthrough, retained path lifetime, and hosted discovery and dispatch. Keep screen changes in the
follow-up issue.
