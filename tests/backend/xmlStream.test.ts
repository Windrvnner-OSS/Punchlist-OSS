import { expect, it } from 'vitest';
import { readXml } from '../../src/backend/xmlStream';
import { WORD } from '../../src/backend/ooxmlNames';

it.each([
  ['w:', 'xmlns:w', WORD.transitional],
  ['legal:', 'xmlns:legal', WORD.transitional],
  ['', 'xmlns', WORD.transitional],
  ['strict:', 'xmlns:strict', WORD.strict],
])('reads qualified names with prefix %s', (prefix, declaration, uri) => {
  const names: string[] = [];
  readXml(`<${prefix}p ${declaration}="${uri}"><${prefix}t/></${prefix}p>`, {
    open: (tag) => names.push(tag.uri === uri ? tag.local : ''),
  });
  expect(names).toEqual(['p', 't']);
});

it.each([
  ['<root>', 'unclosed tag'],
  ['<root>&unknown;</root>', 'undefined entity'],
  ['<x:root/>', 'unbound namespace prefix'],
  ['<root>\u000b</root>', 'disallowed character'],
])('keeps the parser diagnostic for %j', (xml, diagnostic) => {
  expect(() => readXml(xml, {})).toThrow(diagnostic);
});

it('reads a 100 MiB XML part without retaining a tree', () => {
  const row = '<row>' + 'x'.repeat(1000) + '</row>';
  const xml = '<root>' + row.repeat(Math.ceil(100 * 1024 ** 2 / row.length)) + '</root>';
  // Flatten before measuring parser overhead.
  Buffer.byteLength(xml);
  const baseline = process.memoryUsage().heapUsed;
  let peak = baseline;
  let rows = 0;
  readXml(xml, {
    open: ({ local }) => {
      if (local !== 'row') return;
      rows++;
      if (rows % 100 === 0) peak = Math.max(peak, process.memoryUsage().heapUsed);
    },
  });
  expect(rows).toBe(Math.ceil(100 * 1024 ** 2 / row.length));
  expect(peak - baseline).toBeLessThan(80 * 1024 ** 2);
}, 20000);
