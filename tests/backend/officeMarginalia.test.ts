// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { readDirect, type DirectRead } from '../../src/backend/directRead';
import { put, tmp } from './docsKit';
import { deckComments, DIRECT, officeNotes, officeText } from '../../src/backend/officeText';
import { deckWithNotes, zipOf } from './fixtures/zipOf';

vi.mock('../../src/control', async (original) => {
  const { control } = await original<typeof import('../../src/control')>();
  return { control: { ...control, limits: { ...control.limits, unzippedMB: 1 } } };
});

it.each(['w', 'word'])('reads Word comments and replies with the %s prefix', (prefix) => {
  const result = officeText(zipOf({
    'word/document.xml': '<w:p><w:t>Body</w:t></w:p>',
    'word/comments.xml': ('<w:comments><w:comment w:id="1"><w:p>' +
      '<w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:t>Main &amp; first</w:t><w:tab/>' +
      '<w:t>next</w:t><w:br/><w:t>line</w:t></w:p></w:comment>' +
      '<w:comment w:id="2"><w:p><w:t>Reply</w:t></w:p></w:comment>' +
      '<w:comment w:id="3"><w:p><w:t>Last</w:t></w:p></w:comment></w:comments>').replaceAll('w:', `${prefix}:`),
  }), 'Memo.docx');
  expect(result).toMatchObject({
    text: 'Body\n', first: 'Body\n', tracked: 0, comments: 3, notes: 0,
    extra: 'Main & first\tnext\nline\nReply\nLast',
  });
});

it('rejects a Word file with an unclosed comment and marks its text unread', () => {
  const bytes = zipOf({
    'word/document.xml': '<w:p><w:t>Body</w:t></w:p>',
    'word/comments.xml': '<w:comments><w:comment w:id="1"><w:p><w:t>Unclosed</w:t></w:p>',
  });
  const file = put(tmp(), 'Memo.docx', bytes);
  const read: DirectRead = { textUnread: false };
  const handled = readDirect(undefined, 'd1', 'doc1', 'Memo.docx', file, read);
  expect(() => officeText(bytes, 'Memo.docx')).toThrow('Word comments could not be read');
  expect(handled).toBe(true);
  expect(read.textUnread).toBe(true);
  expect(read.words).toBeUndefined();
});

it('counts a self-closing Word comment separately from the comment that follows', () => {
  const bytes = zipOf({
    'word/document.xml': '<w:p><w:t>Body</w:t></w:p>',
    'word/comments.xml': '<w:comments><w:comment w:id="1"/>' +
      '<w:comment w:id="2"><w:p><w:t>Next</w:t></w:p></w:comment></w:comments>',
  });
  expect(officeText(bytes, 'Memo.docx')).toMatchObject({ comments: 2, extra: '\nNext' });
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


it('follows PowerPoint notes when the presentation and relationship parts use alternate XML prefixes', () => {
  const bytes = zipOf({
    'ppt/presentation.xml': '<pres:sldIdLst><pres:sldId id="256" link:id="rId1"/></pres:sldIdLst>',
    'ppt/_rels/presentation.xml.rels': '<pkg:Relationship Id="rId1" Target="slides/slide8.xml"/>',
    'ppt/slides/_rels/slide8.xml.rels': '<pkg:Relationship Type="urn:office/notesSlide" ' +
      'Target="../notesSlides/notesSlide1.xml"/>',
    'ppt/notesSlides/notesSlide1.xml': '<pres:sp><pres:ph type="body"/>' +
      '<draw:p><draw:pPr><draw:tabLst><draw:tab pos="360000"/></draw:tabLst></draw:pPr>' +
      '<draw:t>Amortization adjustment</draw:t></draw:p></pres:sp>',
  });
  expect(officeNotes(bytes)).toEqual([{ slide: 1, text: 'Amortization adjustment' }]);
});


it('keeps reading slide text and notes when the two reads separately fit the unpacking limit', () => {
  const fill = ' '.repeat(512 * 1024);
  const bytes = zipOf({
    'ppt/slides/slide1.xml': `<a:p><a:t>Body</a:t></a:p>${fill}`,
    'ppt/slides/_rels/slide1.xml.rels': '<Relationship Type="urn:office/notesSlide" ' +
      'Target="../notesSlides/notesSlide1.xml"/>',
    'ppt/notesSlides/notesSlide1.xml': `<p:sp><p:ph type="body"/><a:p><a:t>Speaker</a:t></a:p></p:sp>${fill}`,
  });
  expect(officeText(bytes, 'Deck.pptx')).toMatchObject({ text: 'Body\n', extra: 'Speaker', notes: 1 });
});

it.each(['.ppsx', '.ppsm'])('reads notes directly from a %s show', (extension) => {
  const name = `Deck${extension}`;
  expect(DIRECT.test(name)).toBe(true);
  expect(officeText(deckWithNotes(2, 2), name)).toMatchObject({ notes: 1, extra: 'Speakermarker2' });
});

it('keeps modern replies with their parent and uses the current slide order', () => {
  const bytes = zipOf({
    'ppt/presentation.xml': '<p:sldIdLst><p:sldId r:id="rId7" id="999"/><p:sldId id="256" r:id="rId1"/></p:sldIdLst>' +
      '<p14:sectionLst><p14:section><p14:sldIdLst><p14:sldId id="999"/></p14:sldIdLst></p14:section></p14:sectionLst>',
    'ppt/_rels/presentation.xml.rels': '<Relationship Id="rId1" Target="slides/slide1.xml"/>' +
      '<Relationship Id="rId7" Target="slides/slide7.xml"/>',
    'ppt/slides/slide1.xml': '<a:p><a:t>Body</a:t></a:p>',
    'ppt/slides/_rels/slide1.xml.rels': '<Relationship Type="urn:office/comments" Target="../comments/comment3.xml"/>',
    'ppt/commentAuthors.xml': '<p:cmAuthor id="0" name="Legacy"/>',
    'ppt/comments/comment3.xml': '<p:cm authorId="0" dt="legacy"><p:text>Legacy&#9;text&#10;line</p:text></p:cm>',
    'ppt/authors.xml': '<p188:author id="{A}" name="Modern &amp; Co"/><p188:author id="{B}" name="Reply author"/>',
    'ppt/comments/modernComment_4.xml': '<p188:cm authorId="{A}" created="modern">' +
      '<pc:sldMkLst><pc:sldMk sldId="999"/></pc:sldMkLst><p188:replyLst>' +
      '<p188:reply authorId="{B}" created="reply"><p188:txBody><a:p><a:t>Reply</a:t></a:p></p188:txBody>' +
      '</p188:reply></p188:replyLst><p188:txBody><a:p><a:t>First &amp; next</a:t><a:br/>' +
      '<a:t>line</a:t></a:p></p188:txBody></p188:cm>',
  });
  expect(officeText(bytes, 'Deck.pptx')).toMatchObject({
    text: 'Body\n', comments: 3, extra: 'First & next\nline\nReply\nLegacy\ttext\nline',
  });
  expect(deckComments(bytes)).toEqual([
    { slide: 1, by: 'Modern & Co', at: 'modern', text: 'First & next\nline' },
    { slide: 1, by: 'Reply author', at: 'reply', text: 'Reply' },
    { slide: 2, by: 'Legacy', at: 'legacy', text: 'Legacy\ttext\nline' },
  ]);
});
