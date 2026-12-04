// @vitest-environment node
import { expect, it } from 'vitest';
import { officeNotes, officeText } from '../../src/backend/officeText';
import { zipOf } from './fixtures/zipOf';

it('counts each Word comment, including replies, and keeps its formatting outside the body', () => {
  const result = officeText(zipOf({
    'word/document.xml': '<w:p><w:t>Body</w:t></w:p>',
    'word/comments.xml': '<w:comments><w:comment w:id="1"><w:p><w:t>Main &amp; first</w:t><w:tab/>' +
      '<w:t>next</w:t><w:br/><w:t>line</w:t></w:p></w:comment>' +
      '<w:comment w:id="2"><w:p><w:t>Reply</w:t></w:p></w:comment>' +
      '<w:comment w:id="3"><w:p><w:t>Last</w:t></w:p></w:comment></w:comments>',
  }), 'Memo.docx');
  expect(result).toMatchObject({
    text: 'Body\n', first: 'Body\n', tracked: 0, comments: 3, notes: 0,
    extra: 'Main & first\tnext\nline\nReply\nLast',
  });
});

it('keeps only speaker notes with content and follows the slide relationships', () => {
  const parts: Record<string, string> = {};
  for (let slide = 1; slide <= 6; slide++) parts[`ppt/slides/slide${slide}.xml`] = `<a:p><a:t>${slide}</a:t></a:p>`;
  for (const [slide, note] of [[2, 8], [5, 3], [6, 1]]) {
    parts[`ppt/slides/_rels/slide${slide}.xml.rels`] =
      `<Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide"
        Target="../notesSlides/notesSlide${note}.xml"/>`;
    const body = note === 1 ? '' : '<p:sp><p:ph type="body"/><a:p><a:t>Note &amp; text</a:t>' +
      '<a:br/><a:t>more&#9;here</a:t></a:p></p:sp>';
    parts[`ppt/notesSlides/notesSlide${note}.xml`] = body +
      '<p:sp><p:ph type="sldNum"/><a:p><a:fld><a:t>99</a:t></a:fld></a:p></p:sp>' +
      '<p:sp><p:ph type="sldImg"/></p:sp>';
  }
  const bytes = zipOf(parts);
  expect(officeNotes(bytes)).toEqual([
    { slide: 2, text: 'Note & text\nmore\there' },
    { slide: 5, text: 'Note & text\nmore\there' },
  ]);
  const result = officeText(bytes, 'Deck.pptx');
  expect(result).toMatchObject({
    text: '1\n\n2\n\n3\n\n4\n\n5\n\n6\n', first: '1\n', notes: 2, comments: 0,
    extra: 'Note & text\nmore\there\nNote & text\nmore\there',
  });
});

it('labels notes by presentation order even when a hidden slide has a higher part number', () => {
  const bytes = zipOf({
    'ppt/presentation.xml': '<p:sldIdLst><p:sldId id="260" r:id="rId9"/><p:sldId id="259" r:id="rId7"/></p:sldIdLst>',
    'ppt/_rels/presentation.xml.rels': '<Relationship Id="rId7" Target="slides/slide2.xml"/>' +
      '<Relationship Id="rId9" Target="slides/slide9.xml"/>',
    'ppt/slides/slide2.xml': '<a:p><a:t>Visible body</a:t></a:p>',
    'ppt/slides/slide9.xml': '<p:sld show="0"><a:p><a:t>Hidden body</a:t></a:p></p:sld>',
    'ppt/slides/_rels/slide9.xml.rels': '<Relationship Type="urn:office/notesSlide" ' +
      'Target="../notesSlides/notesSlide1.xml"/>',
    'ppt/notesSlides/notesSlide1.xml': '<p:sp><p:ph type="body"/><a:p><a:t>Hidden note</a:t></a:p></p:sp>',
    'ppt/comments/comment1.xml': '<p:cm><p:text>Review comment</p:text></p:cm>',
  });
  expect(officeNotes(bytes)).toEqual([{ slide: 1, text: 'Hidden note' }]);
  const indexed = officeText(bytes, 'Deck.pptx');
  expect(indexed.text).toContain('Hidden body');
  expect(indexed.extra).toBe('Hidden note');
  expect(indexed.comments).toBe(0);
});
