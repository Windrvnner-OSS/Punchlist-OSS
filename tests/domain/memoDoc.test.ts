// The deal memo laid out as an OpenDocument text: well formed, in the template's order, escaped, and labeled.
import { describe, it, expect } from 'vitest';
import { SaxesParser } from 'saxes';
import { memoDocument } from '../../src/domain/memoDoc';
import { sampleMemo } from '../fixtures/memoSample';

/** Parsing fails on malformed XML and decodes entities before we check the memo text. */
function parse(xml: string): { text: string; headings: string[] } {
  const parser = new SaxesParser({ xmlns: true });
  const headings: string[] = [];
  let text = '';
  let heading: string | undefined;
  parser.on('opentag', (tag) => {
    if (tag.name === 'text:h') heading = '';
  });
  const collect = (words: string) => {
    text += words;
    if (heading !== undefined) heading += words;
  };
  parser.on('text', collect);
  parser.on('cdata', collect);
  parser.on('closetag', (tag) => {
    if (tag.name !== 'text:h' || heading === undefined) return;
    headings.push(heading);
    heading = undefined;
  });
  parser.write(xml).close();
  return { text, headings };
}

describe('the memo document', () => {
  it('is well formed, with the sections in order and the references last', () => {
    const xml = memoDocument(sampleMemo(), 'AI');
    expect(parse(xml).headings).toEqual([
      'Project Southridge', 'Summary', 'Risk at a glance', 'Key risks', 'Other risks', 'References',
    ]);
    expect(xml).toContain('<text:h text:style-name="H" text:outline-level="1">References</text:h>');
    expect(xml).toContain('fo:page-width="8.5in" fo:page-height="11in"');
  });

  it('escapes what the records say', () => {
    const xml = memoDocument(sampleMemo(), 'AI');
    expect(xml).toContain('Notice address for the agent differs between drafts &amp; &lt;versions&gt;');
    expect(parse(xml).text).toContain('drafts & <versions>');
  });

  it('credits the model only in the trailing disclaimer, without naming a vendor', () => {
    const { text } = parse(memoDocument(sampleMemo(), 'Assistant'));
    const disclaimer = 'Disclaimer: the summary, the risk ratings and the write-ups of the key risks in this memo '
      + 'were written by Assistant from the deal’s records.';
    expect(text.trimEnd().endsWith(disclaimer)).toBe(true);
    expect(text.split('Assistant').length - 1).toBe(1);
    expect(text).not.toMatch(/North|Cohere|Claude|Anthropic/);
  });

  it('prints the ratings as plain words, with no definition beside them', () => {
    const { text } = parse(memoDocument(sampleMemo(), 'AI'));
    expect(text).not.toMatch(/affects price|affects terms|no effect on terms/i);
  });

  it('leaves out what has nothing in it', () => {
    const memo = { ...sampleMemo(), glance: [], risks: [], minor: [], refs: [] };
    const { text, headings } = parse(memoDocument(memo, 'AI'));
    expect(headings).toEqual(['Project Southridge', 'Summary']);
    expect(text).not.toContain('References');
  });
});
