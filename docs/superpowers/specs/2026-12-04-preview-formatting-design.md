# File preview formatting design

The batch decision (#1766) is to show a source with its file formatting and keep its display text and coordinates.
A spreadsheet opens at its citation and scrolls through its entire used and formatted extent. Ship in order
#1764, #1763, #1765. Record the batch decision in `docs/decisions.md` before implementation.

## Whole sheet

`src/domain/sheets.ts:120–133` currently returns at most 12 columns and 17 rows around a citation, or the first
40 rows without one. Keep the sheet selection and cell coordinates. Remove the preview window and expose the
whole sheet extent, including a cited blank. CSV uses the existing decoder and parser and a plain grid.

Use `DocumentService.page` (`src/ports/index.ts:375`) with an optional inclusive source row range. The initial call
returns sheet dimensions, geometry when available, and the first or cited row. Repeat the same call for visible
rows as needed. Keep parsed data on the backend keyed by the content-derived document ID and selected sheet.
Reuse the bounded page-cache pattern in `src/backend/pageText.ts:33–40,62–80`; its current sheet entries are for
quote checks and carry plain values. Extend that mechanism for preview data and keep shown and plain reads distinct.
Share in-flight reads and drop failed entries for retry. The current converted-PDF cache and app citation cache
are at `src/backend/documents.ts:1274–1288` and `src/app/conversations.ts:425–432`.

Call: use row ranges from the start. At 85,000 × 20 cells averaging 10 ASCII characters, strings and JSON
separators alone are about 22 MB before metadata, parse allocations, or bridge copies. This is an estimate.
Ranges transfer the visible rows and all their columns, with no cap on reachable content. Parse once per cached
open, including when scrolling across ranges or reopening the same content. Use native scrolling, plain row
heights and a virtualized table. At 24 px per row, 85,000 rows occupy about 2.04 million CSS pixels. Introduce
scroll mapping only if the scale test fails because of the browser scroll limit. The app chooses the visible row
range and citation position. The UI reports the viewport and draws the prepared table. #444 is related.

## Workbook formatting

The first formatting test gates the coordinate join with real LibreOffice. Compare its display CSV with the
coordinate-bearing worksheet XML across hidden rows and columns, leading empty rows and columns, and merges.
If coordinates disagree, use a coordinate-bearing display export read from the converted file, preserving empty
positions and merge anchors. Prove that join before applying styles.

For .xlsx and .xlsm, read formatting from the original package. For .xls, .xlsb and .ods, LibreOffice re-exports
to .xlsx. Formatting comes from that re-export, which can change alignment, indent, wrap, fonts, fills, borders,
widths, heights, merges and visibility during translation. Join against the same converted workbook revision.
Reuse package and relationship resolution from `src/backend/xlsxEdit.ts:72–125` and `zipParts.ts`, and display
strings from `src/backend/convert.ts:472–488`. ExcelJS (MIT) reads alignment as stored and adds no default.

Support explicit alignment and default alignment by stored cell type, indent, wrap, font family, size, bold,
italic, underline, strike and color, solid and pattern foreground fills, four border sides, column widths,
row heights, merges and hidden rows and columns. Use CSS ch units in the workbook's default font for column
widths and points for row heights. Retain authored text, styled blanks and the anchor of any merge intersecting
the viewport. Replace the display-text numeric guess in `src/ui/docPanel.tsx:444–453` and its CSS rule.

Call: apply explicit alignment wherever plain CSS represents the file value. Left-align horizontal
centerContinuous, distributed, fill and justify when CSS cannot represent their spreadsheet behavior. Record
those unsupported behaviors in the PR because CSS cannot reproduce their placement, repetition or spacing
semantics. Call: rich text runs, conditional formats and drawings are outside the batch and listed in the PR.
Gradient fills, rotation, reading order, shrink-to-fit and diagonal borders are outside the batch.

Call: for a hidden citation, scroll to the hidden coordinate's position, preserve visibility of every row and
column, mark the neighboring visible heading edge and show none of the hidden cell content.

## Paged documents and audit

PDF.js renders the LibreOffice-generated PDF for Word and PowerPoint and the original PDF for PDF files.
Formatting for converted documents is the converter's output. The repository documents that pagination can
differ across converters, that tracked changes are printed as markup, and that the app supplies the original
file name for file-name fields (`src/backend/documents.ts:340–350`, `src/backend/convert.ts:54–56`,
`docs/decisions.md:313`). The audit checks rendered output for styled .docx and .pptx fixtures, original PDF
bytes and tracked-change markup through the normal preview path.

Call: preserve import dialogs. If the audit reproduces a discrepancy, record it in the PR and stop for a
decision before changing the dialog. The audit inventory and cap trace are in the plan.
