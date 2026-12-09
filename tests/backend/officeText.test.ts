// @vitest-environment node
import { deckPart, wordPart, slidePart } from './fixtures/officeParts';
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { zipOf } from './fixtures/zipOf';
import { officeText, DIRECT } from '../../src/backend/officeText';

const fixture = (n: string) => new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', n)));

const word = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const slide = (text: string) => `<a:p><a:r><a:t>${text}</a:t></a:r></a:p>`;

describe('Word and PowerPoint text read straight from the file', () => {
  it("reads a Word file's paragraphs, with its tracked changes accepted, and counts them as LibreOffice does", () => {
    const notes = officeText(fixture('Notes.docx'), 'Notes.docx');
    expect(notes.text).toBe('Page one of the notes.\n\n\nPage two of the notes.\n\n\nPage three.\n');
    expect(notes.tracked).toBe(0);
    const tracked = officeText(fixture('Tracked.docx'), 'Tracked.docx');
    expect(tracked.tracked).toBe(13);                                                       // LibreOffice's count of the same file (documents.test.ts)
    expect(tracked.text).toContain('MOVEDSENTENCE new place.'); expect(tracked.text).not.toContain('MOVEDSENTENCE old place.');   // moved text is at its new place only
    expect(tracked.text).toContain('INSERTEDROW');
    // a footer is text of the file too, after the body; the title is the body's start
    expect(tracked.text).toContain('Draft FOOTERNEW');
    expect(tracked.first).not.toContain('FOOTERNEW');
    expect(tracked.text.startsWith(tracked.first)).toBe(true);
  });
  it("reads a deck's slides in their order, the first slide giving its title", () => {
    const deck = officeText(fixture('Deck.pptx'), 'Deck.pptx');
    expect(deck.text).toBe('Lender presentation\nProseware Solar & Storage\n\nSecond slide: tariff\n\nTenth slide: interconnection\n');
    expect(deck.first).toBe('Lender presentation\nProseware Solar & Storage\n'); expect(deck.tracked).toBe(0);
  });
  it('throws on a file it cannot read, and covers only the newer formats', () => {
    expect(() => officeText(new TextEncoder().encode('not a zip'), 'Broken.docx')).toThrow();
    expect(() => officeText(fixture('Deck.pptx'), 'Deck.docx')).toThrow('not a Word document');
    expect(['a.docx', 'a.DOCM', 'a.pptx', 'a.pptm'].every((n) => DIRECT.test(n))).toBe(true); expect(['a.doc', 'a.ppt', 'a.rtf', 'a.pdf'].some((n) => DIRECT.test(n))).toBe(false);
  });
  it('reads Word headers, footers and notes as body text and keeps speaker notes separate', () => {
    const docx = officeText(zipOf({
      'word/document.xml': wordPart(word('Body BODYTEXT'), 'document'),
      'word/header1.xml': wordPart(word('HEADERONLY'), 'hdr'),
      'word/footer1.xml': wordPart(word('FOOTERONLY'), 'ftr'),
      'word/footnotes.xml': wordPart(word('FOOTNOTEONLY'), 'footnotes'),
      'word/endnotes.xml': wordPart(word('ENDNOTEONLY'), 'endnotes'),
    }), 'Memo.docx');
    const lines = (text: string) => text.split('\n').filter(Boolean);
    expect(lines(docx.text)).toEqual([
      'Body BODYTEXT', 'HEADERONLY', 'FOOTERONLY', 'FOOTNOTEONLY', 'ENDNOTEONLY',
    ]);
    expect(docx.first).toBe(docx.text.split('\n')[0] + '\n');
    const pptx = officeText(zipOf({
      'ppt/slides/slide1.xml': slidePart(slide('SLIDEONE')),
      'ppt/slides/slide2.xml': slidePart(slide('SLIDETWO')),
      'ppt/notesSlides/notesSlide1.xml': slidePart(slide('NOTESONLY')),
    }), 'Deck.pptx');
    expect(lines(pptx.text)).toEqual(['SLIDEONE', 'SLIDETWO']);
    expect(pptx.first).toBe('SLIDEONE\n');
  });
});

it('rejects truncated Word XML', () => {
  const bytes = zipOf({
    'word/document.xml': '<w:document xmlns:w="http://purl.oclc.org/ooxml/wordprocessingml/main">' +
      '<w:p><w:r><w:t>Completed paragraph</w:t></w:r></w:p>',
  });
  expect(() => officeText(bytes, 'Truncated.docx')).toThrow(
    expect.objectContaining({ cause: expect.objectContaining({ message: expect.stringContaining('unclosed tag') }) }),
  );
});


it('includes Word text-box text in the document body', () => {
  const bytes = zipOf({ 'word/document.xml': wordPart(`<w:txbxContent>${word('BOXONLY')}</w:txbxContent>`) });
  expect(officeText(bytes, 'Memo.docx').text).toContain('BOXONLY');
});

it('reads a Word run tab as a space for indexing and document quote checks', () => {
  const bytes = zipOf({
    'word/document.xml': wordPart('<w:p><w:r><w:t>Interest</w:t><w:tab/><w:t>SOFR</w:t><w:tab/></w:r></w:p>'),
  });
  expect(officeText(bytes, 'Agreement.docx').units).toEqual(['Interest SOFR\n']);
  expect(officeText(bytes, 'Agreement.docx', true).text).toBe('Interest SOFR\n');
});

it('indexes renamed Word prefixes and both AlternateContent branches at deal scale', () => {
  const paragraphs = Array.from({ length: 2_000 }, (_, index) =>
    `<legal:p><legal:t>Paragraph ${index + 1}</legal:t></legal:p>`).join('');
  const body = `<legal:document xmlns:legal="http://purl.oclc.org/ooxml/wordprocessingml/main"
      xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
    ${paragraphs}<mc:AlternateContent>
      <mc:Choice Requires="legal"><legal:p><legal:t>Choice</legal:t></legal:p></mc:Choice>
      <mc:Fallback><legal:p><legal:t>Fallback</legal:t></legal:p></mc:Fallback>
    </mc:AlternateContent></legal:document>`;
  const result = officeText(zipOf({ 'word/document.xml': body }), 'Deal.docx');
  expect(result.text.split('\n')).toHaveLength(2_003);
  expect(result.text).toContain('Paragraph 2000\nChoice\nFallback\n');
});

it('indexes 500 slides with renamed DrawingML prefixes', () => {
  const parts = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [
    `ppt/slides/slide${index + 1}.xml`,
    `<s:sld xmlns:s="http://schemas.openxmlformats.org/presentationml/2006/main"
      xmlns:draw="http://schemas.openxmlformats.org/drawingml/2006/main">
      <draw:p><draw:t>Slide ${index + 1}</draw:t></draw:p></s:sld>`,
  ]));
  const result = officeText(zipOf(parts), 'Deal.pptx');
  expect(result.units).toHaveLength(500);
  expect(result.units[499]).toBe('Slide 500\n');
});

it('keeps chart labels with their slide in presentation order and appends unlisted slides', () => {
  const bytes = zipOf({
    'ppt/presentation.xml': `<presentation xmlns="http://purl.oclc.org/ooxml/presentationml/main"
      xmlns:r="http://purl.oclc.org/ooxml/officeDocument/relationships">
      <sldIdLst><sldId id="12" r:id="first"/><sldId id="13" r:id="second"/></sldIdLst></presentation>`,
    'ppt/_rels/presentation.xml.rels': relationshipXml([
      ['first', 'slide', 'slides/slide9.xml'], ['second', 'slide', 'slides/slide1.xml'],
    ]),
    'ppt/slides/slide1.xml': slidePart(slide('Second')),
    'ppt/slides/slide2.xml': slidePart(slide('Unlisted')),
    'ppt/slides/slide9.xml': slidePart(slide('First')),
    'ppt/slides/_rels/slide9.xml.rels': relationshipXml([['chart', 'chart', '../charts/chart1.xml']]),
    'ppt/charts/chart1.xml': `<chartSpace xmlns="http://schemas.openxmlformats.org/drawingml/2006/chart">
      <chart><title><tx><strRef><strCache><pt idx="0"><v>Forecast</v></pt></strCache></strRef></tx></title>
      <plotArea><barChart><ser><cat><numRef><numCache><pt idx="0"><v>2028</v></pt></numCache></numRef></cat>
      <val><numRef><numCache><pt idx="0"><v>987</v></pt></numCache></numRef></val>
      </ser></barChart></plotArea></chart></chartSpace>`,
  });
  const result = officeText(bytes, 'Deck.pptx');
  expect(result.units).toEqual(['First\nForecast\n2028\n', 'Second\n', 'Unlisted\n']);
});

function relationshipXml(links: [string, string, string][]) {
  const entries = links.map(([id, type, target]) =>
    `<Relationship Id="${id}" Type="http://purl.oclc.org/ooxml/officeDocument/relationships/${type}"
       Target="${target}"/>`);
  return `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    ${entries.join('')}</Relationships>`;
}

it('keeps chartEx labels and SmartArt words with the Word document', () => {
  const bytes = zipOf({
    'word/document.xml': wordPart(word('Portfolio')),
    'word/_rels/document.xml.rels': relationshipXml([
      ['chart', 'chartEx', 'charts/chartEx1.xml'], ['diagram', 'diagramData', 'diagrams/data1.xml'],
    ]),
    'word/charts/chartEx1.xml': `<ext:chartSpace xmlns:ext="http://schemas.microsoft.com/office/drawing/2014/chartex">
      <ext:chartData><ext:data id="0"><ext:strDim type="cat">
        <ext:f>Sheet1!A1</ext:f><ext:lvl ptCount="1"><ext:pt idx="0">Operations</ext:pt></ext:lvl>
      </ext:strDim><ext:numDim type="val"><ext:lvl ptCount="1"><ext:pt idx="0">41</ext:pt></ext:lvl>
      </ext:numDim></ext:data></ext:chartData>
      <ext:chart><ext:title><ext:tx><ext:txData><ext:v>Capital allocation</ext:v></ext:txData></ext:tx></ext:title>
      </ext:chart></ext:chartSpace>`,
    'word/diagrams/data1.xml': `<d:dataModel xmlns:d="http://schemas.openxmlformats.org/drawingml/2006/diagram"
      xmlns:draw="http://schemas.openxmlformats.org/drawingml/2006/main">
      <d:ptLst><d:pt><d:t><draw:p><draw:r><draw:t>Operating model</draw:t></draw:r></draw:p></d:t></d:pt>
      </d:ptLst></d:dataModel>`,
  });
  expect(officeText(bytes, 'Report.docx').text).toBe('Portfolio\nOperations\nCapital allocation\nOperating model\n');
});

it('uses the relationship target even when a Word chart is not in the charts folder', () => {
  const bytes = zipOf({
    'word/document.xml': wordPart(word('Body')),
    'word/_rels/document.xml.rels': relationshipXml([['chart', 'chart', 'figures/quarterly.xml']]),
    'word/figures/quarterly.xml': `<chartSpace xmlns="http://purl.oclc.org/ooxml/drawingml/chart">
      <chart><title><tx><strRef><strCache><pt idx="0"><v>Quarterly</v></pt></strCache></strRef></tx></title>
      </chart></chartSpace>`,
  });
  expect(officeText(bytes, 'Report.docx').text).toBe('Body\nQuarterly\n');
});

it('reads a relationship-named slide and preserves the breaks in its linked chart title', () => {
  const bytes = zipOf({
    'ppt/presentation.xml': `<presentation xmlns="http://purl.oclc.org/ooxml/presentationml/main"
      xmlns:r="http://purl.oclc.org/ooxml/officeDocument/relationships">
      <sldIdLst><sldId id="12" r:id="first"/></sldIdLst></presentation>`,
    'ppt/_rels/presentation.xml.rels': relationshipXml([['first', 'slide', 'quarterly/contract.xml']]),
    'ppt/quarterly/contract.xml': slidePart(slide('Contract')),
    'ppt/quarterly/_rels/contract.xml.rels': relationshipXml([
      ['chart', 'chart', '../charts/chart1.xml'], ['notes', 'notesSlide', '../quarterly/note.xml'],
    ]),
    'ppt/charts/chart1.xml': `<chartSpace xmlns="http://schemas.openxmlformats.org/drawingml/2006/chart"
      xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <chart><title><tx><rich><a:p><a:r><a:t>Change</a:t></a:r><a:br/><a:r><a:t>Orders</a:t></a:r>
      </a:p></rich></tx><txPr><a:p><a:pPr/></a:p></txPr></title></chart></chartSpace>`,
    'ppt/quarterly/note.xml': deckPart('<p:sp><p:ph type="body"/><a:p><a:t>Speaker</a:t></a:p></p:sp>', 'p:notes'),
  });
  expect(officeText(bytes, 'Quarterly.pptx').units).toEqual(['Contract\nChange\nOrders\n', 'Speaker']);
});

it('does not return partial text when the presentation lists a missing slide', () => {
  const bytes = zipOf({
    'ppt/presentation.xml': `<presentation xmlns="http://purl.oclc.org/ooxml/presentationml/main"
      xmlns:r="http://purl.oclc.org/ooxml/officeDocument/relationships">
      <sldIdLst><sldId id="12" r:id="missing"/></sldIdLst></presentation>`,
    'ppt/_rels/presentation.xml.rels': relationshipXml([['missing', 'slide', 'slides/slide9.xml']]),
    'ppt/slides/slide1.xml': slidePart(slide('Not the listed slide')),
  });
  expect(() => officeText(bytes, 'Incomplete.pptx')).toThrow('ppt/slides/slide9.xml');
});

it('reads an unlisted slide that only the content types declare, at any path (#426)', () => {
  const slideType = 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml';
  const bytes = zipOf({
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/ppt/slides/slide1.xml" ContentType="${slideType}"/>
      <Override PartName="/ppt/slides/extra/Later.xml" ContentType="${slideType}"/>
      <Override PartName="/ppt/slides/extra/Other.xml" ContentType="application/xml"/></Types>`,
    'ppt/presentation.xml': `<presentation xmlns="http://schemas.openxmlformats.org/presentationml/2006/main"
      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <sldIdLst><sldId id="1" r:id="one"/></sldIdLst></presentation>`,
    'ppt/_rels/presentation.xml.rels': relationshipXml([['one', 'slide', 'slides/slide1.xml']]),
    'ppt/slides/slide1.xml': slidePart(slide('Listed')),
    'ppt/slides/extra/Later.xml': slidePart(slide('Declared only by type')),
    'ppt/slides/extra/Other.xml': slidePart(slide('Not a slide')),
  });
  expect(officeText(bytes, 'Deck.pptx').units).toEqual(['Listed\n', 'Declared only by type\n']);
});
