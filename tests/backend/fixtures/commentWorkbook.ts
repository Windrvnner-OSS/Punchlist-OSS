import { zipOf } from './zipOf';

export function commentWorkbookParts(legacy: number, threaded: number): Record<string, string> {
  const notes = Array.from({ length: legacy }, (_, index) =>
    `<comment ref="A${index + 1}" authorId="0"><text><r><t>Legacy${index + 1} &amp; first</t></r>` +
    '<r><t>_x0009_next&#10;line</t></r></text></comment>');
  const threads = Array.from({ length: threaded }, (_, index) => {
    const reply = index % 2 ? `parentId="{${index - 1}}"` : `ref="B${index / 2 + 3}"`;
    return `<threadedComment ${reply} id="{${index}}" personId="{A}" dT="2026-01-01T12:00:00Z">` +
      `<text>Threadmarker${index + 1}</text></threadedComment>`;
  });
  if (threaded) notes.push('<comment ref="B3" authorId="1"><text><t>[Threaded comment]</t></text></comment>');
  return {
    'xl/workbook.xml': '<workbook><sheets><sheet name="Debt &amp; Cash" sheetId="7" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationship Id="rId1" Target="worksheets/sheet9.xml"/>',
    'xl/worksheets/_rels/sheet9.xml.rels':
      '<Relationship Type="urn:office/comments" Target="../comments8.xml"/>' +
      '<Relationship Type="urn:office/threadedComment" Target="../threadedComments/threadedComment2.xml"/>',
    'xl/comments8.xml': '<comments><authors><author>Reviewer &amp; Co</author><author>tc={0}</author></authors>' +
      `<commentList>${notes.join('')}</commentList></comments>`,
    'xl/threadedComments/threadedComment2.xml': `<ThreadedComments>${threads.join('')}</ThreadedComments>`,
    'xl/persons/person.xml': '<personList><person id="{A}" displayName="Thread author"/></personList>',
  };
}


export function commentWorkbook(legacy: number, threaded: number): Uint8Array {
  return zipOf(commentWorkbookParts(legacy, threaded));
}
