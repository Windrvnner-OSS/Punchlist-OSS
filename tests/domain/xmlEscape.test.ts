import { SaxesParser } from 'saxes';
import { expect, it } from 'vitest';
import { escapeXmlText, escapeXmlTextAndQuotes } from '../../src/domain/xmlEscape';

function textFromXml(xml: string): string {
  let parsed = '';
  const parser = new SaxesParser();
  parser.on('text', (text) => { parsed += text; });
  parser.write(xml).close();
  return parsed;
}

it('escapes XML once without changing other text and keeps the two quote modes distinct', () => {
  const locations = ['Québec', 'Zürich', 'São Paulo', '東京', 'Kraków'];
  const entities = ['amp', 'quot', 'lt', 'gt', 'apos'];
  for (const location of locations) {
    for (const entity of entities) {
      for (let revision = 1; revision <= 12; revision++) {
        const prefix = `  ${location} lease (rev ${revision})  `;
        const original = `${prefix}&${entity};&${entity}; <]]> "' 🚪  `;
        const escaped = `${prefix}&amp;${entity};&amp;${entity}; &lt;]]&gt; `;
        expect(escapeXmlText(original)).toBe(`${escaped}"' 🚪  `);
        expect(escapeXmlTextAndQuotes(original)).toBe(`${escaped}&quot;' 🚪  `);
        expect(textFromXml(`<v>${escapeXmlText(original)}</v>`)).toBe(original);
        expect(textFromXml(`<v>${escapeXmlTextAndQuotes(original)}</v>`)).toBe(original);
      }
    }
  }
});
