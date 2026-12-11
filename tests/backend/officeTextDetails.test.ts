import { expect, it } from 'vitest';
import { officeText } from '../../src/backend/officeText';
import { relsPart, slidePart, wordPart } from './fixtures/officeParts';
import { zipOf } from './fixtures/zipOf';

it('counts only Word change elements and excludes deleted run text', () => {
  const xml = wordPart('<w:p xmlns:foreign="urn:foreign">' +
    '<w:del><w:r><w:t>Removed</w:t></w:r></w:del>' +
    '<w:ins><w:r><w:t>Inserted</w:t></w:r></w:ins><foreign:ins/></w:p>');
  const result = officeText(zipOf({ 'word/document.xml': xml }), 'Changes.docx');
  expect(result).toMatchObject({ text: 'Inserted\n', tracked: 2 });
});

it('includes cached series labels but not formulas or numeric series values', () => {
  const bytes = zipOf({
    'word/document.xml': wordPart('<w:p><w:t>Body</w:t></w:p>'),
    'word/_rels/document.xml.rels': relsPart(
      '<Relationship Id="chart" Type="urn:office/chart" Target="charts/chart1.xml"/>',
    ),
    'word/charts/chart1.xml': '<chartSpace xmlns="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
      '<chart><plotArea><barChart><ser>' +
      '<tx><strRef><f>Sheet1!B1</f><strCache><pt idx="0"><v>Revenue</v></pt></strCache></strRef></tx>' +
      '<val><numRef><numCache><pt idx="0"><v>5000</v></pt></numCache></numRef></val>' +
      '</ser></barChart></plotArea></chart></chartSpace>',
  });
  expect(officeText(bytes, 'Chart.docx').text).toBe('Body\nRevenue\n');
});

it('keeps every paragraph in a 2,000-paragraph Word body', () => {
  const paragraphs = Array.from({ length: 2_000 }, (_, index) => `Paragraph ${index + 1}`);
  const xml = wordPart(paragraphs.map((text) => `<w:p><w:t>${text}</w:t></w:p>`).join(''));
  const result = officeText(zipOf({ 'word/document.xml': xml }), 'Long.docx');
  expect(result.units).toEqual([paragraphs.join('\n') + '\n']);
});

it('keeps the text of every listed slide in a 500-slide presentation', () => {
  const order = Array.from({ length: 500 }, (_, index) => 500 - index);
  const ids = order.map((number) => `<sldId id="${number + 255}" r:id="slide${number}"/>`).join('');
  const links = order.map((number) => `<Relationship Id="slide${number}" Type="urn:office/slide" ` +
    `Target="slides/slide${number}.xml"/>`).join('');
  const parts = {
    'ppt/presentation.xml': '<presentation xmlns="http://schemas.openxmlformats.org/presentationml/2006/main"' +
      ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      `<sldIdLst>${ids}</sldIdLst></presentation>`,
    'ppt/_rels/presentation.xml.rels': relsPart(links),
    ...Object.fromEntries(order.map((number) =>
      [`ppt/slides/slide${number}.xml`, slidePart(`<a:p><a:t>Slide ${number}</a:t></a:p>`)])),
  };
  expect(officeText(zipOf(parts), 'Long.pptx').units).toEqual(order.map((number) => `Slide ${number}\n`));
});

it('does not index a Word deleted-text element as current text', () => {
  const xml = wordPart('<w:p><w:r><w:t>Current</w:t></w:r><w:r><w:delText>Removed</w:delText></w:r></w:p>');
  expect(officeText(zipOf({ 'word/document.xml': xml }), 'Changes.docx').text).toBe('Current\n');
});

it('keeps nonbreaking hyphens and encoded symbols in Word run order', () => {
  const xml = wordPart(
    '<w:p><w:r><w:t>non</w:t><w:noBreakHyphen/><w:t>re</w:t><w:softHyphen/><w:t>course</w:t>' +
    '<w:sym w:font="Wingdings" w:char="F0FC"/></w:r></w:p>',
  );
  expect(officeText(zipOf({ 'word/document.xml': xml }), 'Terms.docx').text).toBe('non‑re\u00ADcourse\uF0FC\n');
});
