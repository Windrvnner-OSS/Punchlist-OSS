// @vitest-environment node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { libreOfficeConverter } from '../../src/backend/convert';
import { run } from '../../src/backend/officeProcess';
import { indexedSheetText } from '../../src/backend/indexedSheetText';
import { exportDocument } from '../../src/domain/sheets';
import { put, tmp } from './docsKit';
import { hasOffice, soffice } from './officePrerequisites';
import { THREADED_COMMENT } from '../../src/backend/ooxmlNames';
import { relsPart } from './fixtures/officeParts';
import { expect, it, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { sheetComments } from '../../src/backend/sheetComments';
import { zipOf } from './fixtures/zipOf';
import { commentWorkbook, commentWorkbookParts } from './fixtures/commentWorkbook';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;

it('maps worksheet relationships, author names and replies and skips the matching legacy stub', () => {
  expect(sheetComments(commentWorkbook(1, 2))).toEqual([
    { sheet: 'Debt & Cash', cell: 'A1', by: 'Reviewer & Co', at: '', text: 'Legacy1 & first\tnext\nline' },
    { sheet: 'Debt & Cash', cell: 'B3', by: 'Thread author', at: '2026-01-01T12:00:00Z', text: 'Threadmarker1' },
    { sheet: 'Debt & Cash', cell: 'B3', by: 'Thread author', at: '2026-01-01T12:00:00Z', text: 'Threadmarker2' },
  ]);
});

it('keeps a self-closing threaded comment before a nonempty reply and uses the cell Excel displays', () => {
  const parts = commentWorkbookParts(0, 2);
  parts['xl/threadedComments/threadedComment2.xml'] =
    `<ThreadedComments xmlns="${THREADED_COMMENT}"><threadedComment id="{0}" personId="{A}" ref="C9"/>` +
    '<threadedComment id="{1}" parentId="{0}" personId="{A}"><text>Reply</text></threadedComment></ThreadedComments>';
  expect(sheetComments(zipOf(parts))).toEqual([
    { sheet: 'Debt & Cash', cell: 'B3', by: 'Thread author', at: '', text: '' },
    { sheet: 'Debt & Cash', cell: 'B3', by: 'Thread author', at: '', text: 'Reply' },
  ]);
});

it('refuses a workbook with a truncated referenced comment part', () => {
  const parts = commentWorkbookParts(1, 0);
  parts['xl/comments8.xml'] = '<comments><commentList><comment ref="B3">';
  expect(() => sheetComments(zipOf(parts))).toThrow(/comment part/);
});

it('follows the legacy comment relationship when the part is in a comments directory', () => {
  const parts = commentWorkbookParts(1, 0);
  parts['xl/comments/comment1.xml'] = parts['xl/comments8.xml'];
  delete parts['xl/comments8.xml'];
  parts['xl/worksheets/_rels/sheet9.xml.rels'] =
    relsPart('<Relationship Id="note" Type="urn:office/comments" Target="../comments/comment1.xml"/>');
  expect(sheetComments(zipOf(parts))[0]?.text).toBe('Legacy1 & first\tnext\nline');
});

it('uses the actual worksheet target to find comments in a nested package path', () => {
  const parts = commentWorkbookParts(1, 0);
  const workbookRels = 'xl/_rels/workbook.xml.rels';
  parts[workbookRels] = parts[workbookRels].replace('worksheets/sheet9.xml', 'custom/nested/debt.xml');
  delete parts['xl/worksheets/_rels/sheet9.xml.rels'];
  parts['xl/custom/nested/_rels/debt.xml.rels'] =
    relsPart('<Relationship Id="note" Type="urn:office/comments" Target="../../comments8.xml"/>');
  expect(sheetComments(zipOf(parts))[0]?.text).toBe('Legacy1 & first\tnext\nline');
});

it('has no comments when the package has no workbook', () => {
  expect(sheetComments(zipOf({}))).toEqual([]);
});

it('has no comments when the package points to a missing workbook', () => {
  const parts = commentWorkbookParts(1, 0);
  parts['_rels/.rels'] = relsPart('<Relationship Id="book" Type="urn:office/officeDocument" Target="book.xml"/>');
  expect(sheetComments(zipOf(parts))).toEqual([]);
});

it('finds comments when the package links to a workbook outside its usual path', () => {
  const parts = commentWorkbookParts(1, 0);
  parts['_rels/.rels'] = relsPart(
    '<Relationship Id="book" Type="urn:office/officeDocument" Target="custom/book.xml"/>',
  );
  parts['custom/book.xml'] = parts['xl/workbook.xml'];
  parts['custom/_rels/book.xml.rels'] =
    parts['xl/_rels/workbook.xml.rels'].replace('worksheets/sheet9.xml', '../xl/worksheets/sheet9.xml');
  delete parts['xl/workbook.xml'];
  delete parts['xl/_rels/workbook.xml.rels'];
  expect(sheetComments(zipOf(parts))[0]?.text).toBe('Legacy1 & first\tnext\nline');
});

it.skipIf(!hasOffice)('indexes cell notes in Calc-produced ODS and legacy Excel workbooks', async () => {
  const dir = tmp();
  const note = '<office:annotation><text:p>Collateral caveat</text:p></office:annotation>';
  const flat = exportDocument('Debt', [['Balance']]).replace('<text:p>Balance', note + '<text:p>Balance');
  const source = put(dir, 'Model.fods', flat);
  const profile = path.join(dir, 'lo');
  const converter = libreOfficeConverter({ soffice, profile });
  for (const filter of ['ods', 'xls:MS Excel 97']) {
    await run(soffice, [
      `-env:UserInstallation=${pathToFileURL(profile).href}`, '--headless',
      '--convert-to', filter, '--outdir', dir, source,
    ], processTimeout);
    const file = path.join(dir, `Model.${filter.split(':')[0]}`);
    const read = await indexedSheetText(
      file, 'deal', 'document', fileToRead => converter.sheets!(fileToRead), undefined, undefined, converter, 1,
    );
    expect.soft(read.comments, filter).toBe(1);
    expect.soft(read.words, filter).toContain('collateral');
  }
}, processTimeout);
