// @vitest-environment node
import { expect, it } from 'vitest';
import { sheetComments } from '../../src/backend/sheetComments';
import { zipOf } from './fixtures/zipOf';
import { commentWorkbook, commentWorkbookParts } from './fixtures/commentWorkbook';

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
    '<ThreadedComments><threadedComment id="{0}" personId="{A}" ref="C9"/>' +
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
    '<Relationship Type="urn:office/comments" Target="../comments/comment1.xml"/>';
  expect(sheetComments(zipOf(parts))[0]?.text).toBe('Legacy1 & first\tnext\nline');
});
