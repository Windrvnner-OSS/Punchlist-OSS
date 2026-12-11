// @vitest-environment node
import { expect, test } from 'vitest';
import { render } from '../../src/cli/output';
import { ok } from '../../src/domain/result';

const rawControls = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/u;
const decode = (value: string): unknown => JSON.parse('"' + value.replaceAll('"', '\\"') + '"');

const values = [
  ' Signed\r\nCopy details=Annex\rEnd\t ',
  'C:\\notes\\new "copy" — café',
  '\u001b[2J\u009b31m\u009d0;Title\u0007\u0000\b\f\u007f\u2028\u2029',
];

test.each(values.map((value, index) => ({ value, page: index + 1 })))('paged text preserves page $page', ({
  value, page,
}) => {
  const field = 'file\tname';
  const data = { items: [{ [field]: value, details: { copy: value } }, value], page, pages: 3, total: 9 };
  const outcome = ok({ kind: 'action' as const, data });
  const jsonData = JSON.parse(render('docs', null, outcome, 'json').text).data;
  const { text } = render('docs', null, outcome, 'text');
  expect(text).not.toMatch(rawControls);
  const lines = text.split('\n');
  expect(lines).toHaveLength(3);
  const separator = lines[0].indexOf('=');
  const name = decode(lines[0].slice(0, separator)) as string;
  const detailsStart = lines[0].indexOf(' details={');
  const shown = decode(lines[0].slice(separator + 1, detailsStart));
  expect([
    { [name]: shown, details: JSON.parse(lines[0].slice(detailsStart + ' details='.length)) },
    decode(lines[1]),
  ]).toEqual(jsonData.items);
  expect(lines[2]).toBe('Page ' + jsonData.page + ' of ' + jsonData.pages + ' (' + jsonData.total + ' in all)');
});
