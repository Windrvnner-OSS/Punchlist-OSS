// The deal memo laid out as an OpenDocument text: well formed, in the template's order, escaped, and labeled.
import { describe, it, expect } from 'vitest';
import { SaxesParser } from 'saxes';
import { splitPieces } from '../../src/domain/cite';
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
    const xml = memoDocument(sampleMemo(), 'AI').xml!;
    expect(parse(xml).headings).toEqual([
      'Project Southridge', 'Summary', 'Risk at a glance', 'Key risks', 'Other risks', 'References',
    ]);
    expect(xml).toContain('<text:h text:style-name="H" text:outline-level="1">References</text:h>');
    expect(xml).toContain('fo:page-width="8.5in" fo:page-height="11in"');
  });

  it('escapes what the records say', () => {
    const xml = memoDocument(sampleMemo(), 'AI').xml!;
    expect(xml).toContain('Notice address for the agent differs between drafts &amp; &lt;versions&gt;');
    expect(parse(xml).text).toContain('drafts & <versions>');
  });

  it('renders complete smaller-risk text with each reference beside its claim', () => {
    const memo = sampleMemo();
    const condition = 'No payment is due until the escrow agent confirms receipt.';
    const first = 'The signed mandate requires written instructions before any release from the escrow account. '
      + 'The instructions must state the amount and identify the account to be credited.';
    const second = ' Both parties must deliver their signed counterparts to the escrow agent before closing.';
    memo.risks = [];
    memo.minor = memo.minor.slice(0, 1);
    memo.minor[0].detail = [
      { text: first, refs: [1] },
      { text: second, refs: [2] },
      { text: ' ' + condition, refs: [3] },
    ];
    memo.refs = ['Mandate, p. 2', 'Instructions, p. 4', 'Escrow agreement, p. 8'];
    const { text } = parse(memoDocument(memo, 'AI').xml!);
    expect(text).toContain(`${first}1${second}2 ${condition}3`);
    expect(text).toContain('References\n1.Mandate, p. 2\n2.Instructions, p. 4\n3.Escrow agreement, p. 8');
  });

  it('keeps literal entity spellings and quotes in memo text', () => {
    const memo = sampleMemo();
    const original = `  Québec &amp; <draft> "terms"'  `;
    memo.summary = [original];
    const xml = memoDocument(memo, 'AI').xml!;
    expect(xml).toContain("  Québec &amp;amp; &lt;draft&gt; &quot;terms&quot;'  ");
    expect(parse(xml).text).toContain(original);
  });

  it('credits the model only in the trailing disclaimer, without naming a vendor', () => {
    const { text } = parse(memoDocument(sampleMemo(), 'Assistant').xml!);
    const disclaimer = 'Disclaimer: the summary, the risk ratings and the write-ups of the key risks in this memo '
      + 'were written by Assistant from the deal’s records.';
    expect(text.trimEnd().endsWith(disclaimer)).toBe(true);
    expect(text.split('Assistant').length - 1).toBe(1);
    expect(text).not.toMatch(/North|Cohere|Claude|Anthropic/);
  });

  it('prints the ratings as plain words, with no definition beside them', () => {
    const { text } = parse(memoDocument(sampleMemo(), 'AI').xml!);
    expect(text).not.toMatch(/affects price|affects terms|no effect on terms/i);
  });

  it('leaves out what has nothing in it', () => {
    const memo = { ...sampleMemo(), glance: [], risks: [], minor: [], refs: [] };
    const { text, headings } = parse(memoDocument(memo, 'AI').xml!);
    expect(headings).toEqual(['Project Southridge', 'Summary']);
    expect(text).not.toContain('References');
  });
});

it('reports unrepresentable text at its finding and paragraph without making a changed memo', () => {
  const memo = sampleMemo();
  const finding = memo.risks[0];
  finding.paras[0][0].text = 'First\u000bsecond';
  expect(memoDocument(memo, 'AI')).toEqual({
    xml: null,
    unwritten: [{ where: `Finding "${finding.title}", paragraph 1`, character: 'U+000B' }],
  });
});

it('writes valid CR, LF, and tab to the memo XML', () => {
  const memo = sampleMemo();
  memo.summary = ['Line one\tvalue\nLine two\rLine three'];
  const readable = memoDocument(memo, 'AI');
  expect(readable.unwritten).toEqual([]);
  expect(readable.xml).toContain(memo.summary[0]);
});

it('prints control characters in an unwritten finding label as code points', () => {
  const memo = sampleMemo();
  const finding = memo.risks[0];
  finding.title = 'First\rsecond\u000bthird';
  finding.paras[0][0].text = 'First\u000bsecond';
  expect(memoDocument(memo, 'AI').unwritten).toContainEqual({
    where: 'Finding "FirstU+000DsecondU+000Bthird", paragraph 1',
    character: 'U+000B',
  });
});

it('refuses a lone surrogate, which XML 1.0 cannot carry', () => {
  const memo = sampleMemo();
  memo.summary = ['A\ud800B'];
  expect(memoDocument(memo, 'AI')).toEqual({
    xml: null,
    unwritten: [{ where: 'Summary paragraph 1', character: 'U+D800' }],
  });
});

it('checks the last of 1,100,000 facts without dropping it', () => {
  const facts = Array<string>(1_099_999).fill('Financing in place').concat('Invalid\u0000');
  const result = memoDocument({ ...sampleMemo(), facts }, 'AI');
  expect(result.xml).toBeNull();
  expect(result.unwritten).toEqual([{ where: 'Deal heading', character: 'U+0000' }]);
});

it('keeps the memo XML byte for byte when a whole text run ends at its citation', () => {
  const memo = sampleMemo();
  const [risk, ...other] = memo.risks;
  const render = (parts: typeof risk.paras[number]) =>
    memoDocument({ ...memo, risks: [{ ...risk, paras: [parts] }, ...other] }, 'AI').xml;
  const xml = render(splitPieces(['Background. Text  ', { cite: 1 }, ' Next.', { absent: true }]));
  const before = render([
    { text: 'Background. ', refs: [] }, { text: 'Text', refs: [1] }, { text: ' Next.', refs: [] },
  ]);
  expect(xml).toBe(before);
  expect(xml).toContain('Text<text:span text:style-name="Sup">1</text:span> Next.');
});
