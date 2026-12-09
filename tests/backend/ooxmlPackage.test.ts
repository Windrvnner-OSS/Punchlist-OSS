import { expect, it } from 'vitest';
import { partsOfContentType, relationships, SLIDE_CONTENT_TYPE, slideOrdinals } from '../../src/backend/ooxmlPackage';
import { OFFICE_REL, PACKAGE_REL, PRESENTATION } from '../../src/backend/ooxmlNames';

it('resolves internal relationships by type and URI', () => {
  const xml = `<pkg:Relationships xmlns:pkg="${PACKAGE_REL}">
    <pkg:Relationship Id="chart" Type="${OFFICE_REL.strict}/chart" Target="../charts/chart&amp;1.xml"/>
    <pkg:Relationship Id="web" Type="${OFFICE_REL.strict}/chart" Target="https://example.com" TargetMode="External"/>
  </pkg:Relationships>`;
  expect([...relationships(xml, 'ppt/slides/slide20.xml')]).toEqual([
    ['chart', { type: 'chart', target: 'ppt/charts/chart&1.xml' }],
  ]);
});

it('reads presentation order with renamed strict namespace prefixes', () => {
  const parts = new Map([
    ['ppt/presentation.xml', Buffer.from(
      `<show:presentation xmlns:show="${PRESENTATION.strict}" xmlns:link="${OFFICE_REL.strict}">
         <show:sldIdLst><show:sldId id="12" link:id="b"/><show:sldId id="13" link:id="a"/></show:sldIdLst>
       </show:presentation>`,
    )],
    ['ppt/_rels/presentation.xml.rels', Buffer.from(`<Relationships xmlns="${PACKAGE_REL}">
      <Relationship Id="a" Type="${OFFICE_REL.strict}/slide" Target="slides/slide1.xml"/>
      <Relationship Id="b" Type="${OFFICE_REL.strict}/slide" Target="slides/slide2.xml"/>
    </Relationships>`)],
  ]);
  expect([...slideOrdinals(parts)!.paths]).toEqual([['ppt/slides/slide2.xml', 1], ['ppt/slides/slide1.xml', 2]]);
});

it('resolves a part type by its Override first, then its extension Default, in any capitals (#426)', () => {
  const xml = `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="XML" ContentType="application/xml"/>
    <Default Extension="slide" ContentType="${SLIDE_CONTENT_TYPE}"/>
    <Override PartName="/ppt/slides/A.xml" ContentType="${SLIDE_CONTENT_TYPE}"/>
    <Override PartName="/ppt/slides/B.slide" ContentType="application/xml"/></Types>`;
  const names = ['ppt/slides/a.xml', 'ppt/slides/B.slide', 'ppt/slides/c.slide', 'ppt/slides/d.xml'];
  expect(partsOfContentType(xml, names, SLIDE_CONTENT_TYPE)).toEqual(['ppt/slides/a.xml', 'ppt/slides/c.slide']);
  expect(partsOfContentType(undefined, names, SLIDE_CONTENT_TYPE)).toEqual([]);
});
