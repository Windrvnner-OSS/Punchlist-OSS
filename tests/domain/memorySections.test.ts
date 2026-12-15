import { describe, expect, it } from 'vitest';
import {
  addSection, joinSections, removeSection, renameSection, replaceSection, splitSections,
} from '../../src/domain/memorySections';

const text = 'Notes\n## Price\nA\n## Timeline\nB\n';
const price = { heading: 'Price', shown: 'A\n' };

describe('memory sections', () => {
  it('splits at any ## line and keeps the text before the first as preamble', () => {
    const { preamble, sections } = splitSections(text);
    expect(preamble).toBe('Notes\n');
    expect(sections.map(({ heading, text: body }) => [heading, body])).toEqual([['Price', 'A\n'], ['Timeline', 'B\n']]);
  });

  it.each([
    ['empty', ''], ['preamble only', 'x\n'], ['CRLF', '## A\r\nx\r\n## B\r\ny\r\n'], ['no final eol', '## A\nx'],
  ])(
    'joins back to the same text: %s', (_name, input) => {
      expect(joinSections(splitSections(input))).toBe(input);
    },
  );

  it('replaces one section and leaves the rest byte-identical', () => {
    expect(replaceSection(text, price, 'New\n')).toEqual({ ok: true, text: 'Notes\n## Price\nNew\n## Timeline\nB\n' });
  });

  it('ends a body that lacks a final line break so the next heading stays on its own line', () => {
    expect(replaceSection(text, price, 'New')).toEqual({ ok: true, text: 'Notes\n## Price\nNew\n## Timeline\nB\n' });
    expect(replaceSection(text, price, 'A')).toEqual({ ok: true, text });
  });

  it('returns the same text when the body is unchanged', () => {
    expect(replaceSection(text, price, 'A\n')).toEqual({ ok: true, text });
  });

  it('refuses a target that is missing or whose text changed since it was shown', () => {
    expect(replaceSection(text, { heading: 'Gone', shown: '' }, 'x')).toMatchObject({ ok: false });
    expect(replaceSection(text, { heading: 'Price', shown: 'old\n' }, 'x')).toMatchObject({ ok: false });
  });

  it('adds a section after the others, ending the previous line', () => {
    expect(addSection('## A\nx', 'B', 'y\n')).toEqual({ ok: true, text: '## A\nx\n## B\ny\n' });
  });

  it('skips an add that repeats a section exactly, as Open WebUI skips a duplicate', () => {
    expect(addSection(text, 'Price', 'A\n')).toEqual({ ok: true, text });
  });

  it('refuses to add a different body to a heading that exists, or rename onto one', () => {
    expect(addSection(text, 'Price', 'x')).toMatchObject({ ok: false });
    expect(renameSection(text, price, 'Timeline')).toMatchObject({ ok: false });
  });

  it('renames and removes in place', () => {
    expect(renameSection(text, price, 'Terms')).toEqual({ ok: true, text: 'Notes\n## Terms\nA\n## Timeline\nB\n' });
    expect(removeSection(text, price)).toEqual({ ok: true, text: 'Notes\n## Timeline\nB\n' });
  });

  it('refuses text with a line that starts a section, and a heading that is not one line', () => {
    expect(replaceSection(text, price, 'x\n## Sneaky\n')).toMatchObject({ ok: false });
    expect(addSection(text, 'a\nb', 'x')).toMatchObject({ ok: false });
  });

  it('refuses a heading that more than one section holds, as Claude refuses a non-unique match', () => {
    const twice = '## A\n## A\nx\n';
    const result = replaceSection(twice, { heading: 'A', shown: 'x\n' }, 'y');
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('More than one') });
    expect(removeSection(twice, { heading: 'A', shown: '' })).toMatchObject({ ok: false });
  });

  it('keeps a heading on its own line when its empty last section gets a body', () => {
    expect(replaceSection('## Terms', { heading: 'Terms', shown: '' }, 'Buyer pays.')).toEqual({
      ok: true, text: '## Terms\nBuyer pays.\n',
    });
  });

  it('refuses a heading the parser would not read back, such as one with a line separator', () => {
    expect(addSection(text, 'a\u2028b', 'x')).toMatchObject({ ok: false });
  });

  it('closes a replaced body with the line break the topic already uses', () => {
    const crlf = '## A\r\nx\r\n## B\r\ny\r\n';
    expect(replaceSection(crlf, { heading: 'A', shown: 'x\r\n' }, 'z')).toEqual({
      ok: true, text: '## A\r\nz\r\n## B\r\ny\r\n',
    });
  });

  it('skips a repeat whose text differs only in line endings from a CRLF topic', () => {
    const text = '## C\r\nz\r\n';
    expect(addSection(text, 'C', 'z\n')).toEqual({ ok: true, text });
  });

  it('does not split a section at a heading-looking line inside a code fence', () => {
    const text = '## A\n```\n## not a heading\n```\n## B\ny\n';
    expect(splitSections(text).sections.map((section) => section.heading)).toEqual(['A', 'B']);
    expect(joinSections(splitSections(text))).toBe(text);
  });

  it('accepts model text that holds a heading-looking line inside a code fence', () => {
    const body = '```\n## example\n```\n';
    expect(addSection('', 'Terms', body)).toEqual({ ok: true, text: `## Terms\n${body}` });
  });

  it('keeps the blank line before the next heading when a section is replaced', () => {
    const text = '## A\nx\n\n## B\ny\n';
    expect(replaceSection(text, { heading: 'A', shown: 'x\n\n' }, 'n')).toEqual({
      ok: true, text: '## A\nn\n\n## B\ny\n',
    });
  });

  it('refuses text that opens a code fence it does not close, which would hide the sections after it', () => {
    const text = '## A\nx\n## B\ny\n';
    const refused = { ok: false, reason: expect.stringContaining('unclosed code fence') };
    expect(replaceSection(text, { heading: 'A', shown: 'x\n' }, '```js\ncode')).toEqual(refused);
    expect(addSection(text, 'C', '~~~\ncode')).toEqual(refused);
  });

  it('refuses an add that a person\'s unclosed fence would swallow, so a repeat cannot grow the topic', () => {
    const text = '## A\n```\nx\n';
    expect(addSection(text, 'B', 'b text')).toMatchObject({ ok: false });
  });

  it('reads a heading with a tab after the hashes, as CommonMark does, and writes it back as it was', () => {
    const tabbed = '##\tA\nx\n## B\ny\n';
    expect(splitSections(tabbed).sections.map((section) => section.heading)).toEqual(['A', 'B']);
    expect(joinSections(splitSections(tabbed))).toBe(tabbed);
    expect(replaceSection(tabbed, { heading: 'A', shown: 'x\n' }, 'z')).toEqual({
      ok: true, text: '##\tA\nz\n## B\ny\n',
    });
  });

  it('does not grow the blank lines when the replacement already ends with them', () => {
    const text = '## A\nx\n\n## B\ny\n';
    const again = replaceSection(text, { heading: 'A', shown: 'x\n\n' }, 'x\n\n');
    expect(again).toEqual({ ok: true, text });
  });

  it('names a person\'s section that leaves a fence open, and does not change or remove it', () => {
    const text = '## A\n```\ncode\n## B\ny\n';
    const named = { ok: false, reason: expect.stringContaining('Section "A" leaves a code fence or HTML block open') };
    expect(replaceSection(text, { heading: 'A' }, 'fixed')).toEqual(named);
    expect(removeSection(text, { heading: 'A' })).toEqual(named);
    expect(addSection(text, 'C', 'c')).toEqual(named);
  });

  it('says HTML block as well when text leaves one open', () => {
    expect(addSection('', 'A', '<div>\ntext')).toEqual({
      ok: false, reason: 'Section text cannot hold an unclosed code fence or HTML block',
    });
  });

  it('treats a heading-looking line inside an HTML block as text', () => {
    const html = '## A\n<div>\n## not\n</div>\n\n## B\ny\n';
    expect(splitSections(html).sections.map((section) => section.heading)).toEqual(['A', 'B']);
  });

  it('refuses an exact repeat when the heading is held by more than one section', () => {
    expect(addSection('## A\nx\n## A\ny\n', 'A', 'x\n')).toMatchObject({ ok: false });
  });

  it('refuses a second operation on a section the first one changed', () => {
    const first = renameSection(text, price, 'Terms');
    if (!first.ok) throw new Error(first.reason);
    expect(replaceSection(first.text, price, 'x')).toMatchObject({ ok: false });
  });

  it('stays the same size over repeated operations at scale', () => {
    const body = `${'x'.repeat(2000)}\n`;
    let held = '';
    const sizes: number[] = [];
    for (let run = 0; run < 10; run++) {
      for (let n = 0; n < 40; n++) {
        const heading = `Section ${n}`;
        const current = splitSections(held).sections.find((one) => one.heading === heading);
        const done = current
          ? replaceSection(held, { heading, shown: current.text }, body)
          : addSection(held, heading, body);
        if (!done.ok) throw new Error(done.reason);
        held = done.text;
      }
      sizes.push(held.length);
    }
    expect(splitSections(held).sections).toHaveLength(40);
    expect(new Set(sizes).size).toBe(1);
  });
});
