// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { markerPieces, splitCited } from '../../src/domain/cite';
import { editorText } from '../../src/app/citedEditorText';
import { CitedEditor, tagLabel, TAG_MAX } from '../../src/ui/citedEditor';
import { TEXT_MAX } from '../../src/domain/importExport';
import type { Source } from '../../src/domain/model';

const source = (doc: string): Source => ({ doc, loc: 'p. 1', docId: `doc_${doc.length}` });

describe('markers cut out for the finding editor (#636)', () => {
  it('joined back, the pieces are the text exactly, for any text', () => {
    const texts = ['One. [1] Two. [2]', 'One [1]. Two [2].', '[1] Starts', 'Ends [1][2]', 'clause [4] and [2019]'];
    texts.push('', '  [1]  ');
    for (const text of texts) {
      expect(markerPieces(text, 3).map((p) => p.text).join('')).toBe(text);
    }
  });
  it('only a number naming a source is a marker, the rule the reading view uses', () => {
    const text = 'A [1]. B [4]. C [2019]. D [0]. E [3].';
    const refs = markerPieces(text, 3).flatMap((p) => (p.ref ? [p.ref] : []));
    const read = splitCited(text, 3).flatMap((p) => p.refs);
    expect(refs).toEqual([1, 3]);
    expect(refs).toEqual(read);
    expect(markerPieces('A [1].', 0).some((p) => p.ref)).toBe(false);
  });
});

describe('a tag\'s words', () => {
  it('the title without its file type; at most 30 characters, cut with an ellipsis', () => {
    expect(tagLabel('Technical advisor report.pdf')).toBe('Technical advisor report');
    expect(tagLabel('Financial model.xlsx')).toBe('Financial model');
    const long = tagLabel('Information memorandum (final, as circulated to lenders).pdf');
    expect(long).toBe('Information memorandum (final…');
    expect([...long].length).toBe(TAG_MAX);
  });
  it('never cuts a letter in half or leaves a space before the ellipsis', () => {
    expect(tagLabel(`${'é'.repeat(28)} 👍🏽👍🏽👍🏽.pdf`)).toBe(`${'é'.repeat(28)}…`);
    expect(tagLabel(`${'a'.repeat(28)} bcdef.pdf`)).toBe(`${'a'.repeat(28)}…`);
  });
});

describe('the finding editor', () => {
  const mount = async (text: string, sources: Source[]) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    await act(() => {
      render(<CitedEditor id="fe-body" label="Detail" text={text} sources={sources} onText={() => undefined} />, host);
    });
    return { box: host.querySelector('#fe-body') as HTMLElement };
  };
  it('edits the words of an absent sentence without showing its marker', async () => {
    const { box } = await mount('Date unknown. [absent] Rate agreed. [1]', [source('Report.pdf')]);
    expect(editorText(box)).toBe('Date unknown. Rate agreed. [1]');
  });
  const capturePaste = (box: HTMLElement, types: Record<string, string>) => {
    const inserted = document.createElement('div');
    const exec = vi.fn((_operation: string, _ui: boolean, value: string) => {
      inserted.innerHTML = value;
      return true;
    });
    const previous = Object.getOwnPropertyDescriptor(document, 'execCommand');
    Object.defineProperty(document, 'execCommand', { configurable: true, value: exec });
    try {
      const paste = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(paste, 'clipboardData', { value: { getData: (type: string) => types[type] ?? '' } });
      box.dispatchEvent(paste);
      return inserted;
    } finally {
      if (previous) Object.defineProperty(document, 'execCommand', previous);
      else Reflect.deleteProperty(document, 'execCommand');
    }
  };

  const atLimit = (room: number) => {
    const detail = 'The annual budget accompanies the compliance certificate. ';
    return detail.repeat(Math.ceil(TEXT_MAX / detail.length)).slice(0, TEXT_MAX - room);
  };
  it('shows each marker as a tag and gives back the stored text unchanged, at a long finding\'s scale', async () => {
    const sources = Array.from({ length: 40 }, (_, i) => source(`Data room document ${i + 1}.pdf`));
    const sentence = (p: number, s: number) => `Sentence ${s} of paragraph ${p} cites. [${((p * 4 + s) % 40) + 1}]`;
    const paragraph = (p: number) => Array.from({ length: 4 }, (_, s) => sentence(p, s)).join(' ');
    const paragraphs = Array.from({ length: 12 }, (_, p) => paragraph(p));
    const text = `${paragraphs.join('\n\n')} Clause [41] stays words.`;
    const { box } = await mount(text, sources);
    expect(box.querySelectorAll('.ctag').length).toBe(48);
    expect(box.textContent?.replace('[41]', '')).not.toMatch(/\[\d+\]/);
    expect(box.textContent).toContain('Clause [41] stays words.');
    expect(editorText(box)).toBe(text);
  });
  it('reads browser-made line breaks as new lines', () => {
    const box = document.createElement('div');
    box.innerHTML = 'One.<span data-marker="[1]">Doc</span><div>Two.<br></div><div><br></div><p>Three.</p>';
    expect(editorText(box)).toBe('One.[1]\nTwo.\n\n\n\nThree.');
  });

  it('uses only the text from HTML-only paste, omitting scripts and styles', async () => {
    const { box } = await mount('', []);
    const html = '<p>First <b>word</b><script>discard script</script></p><style>discard style</style> tail ';
    const inserted = capturePaste(box, { 'text/html': html });
    expect(editorText(inserted)).toBe('First word tail ');
    expect(inserted.childElementCount).toBe(0);
  });

  it('prefers cited passages and falls back to exact plain text for a malformed passage', async () => {
    const { box } = await mount('', []);
    const types = {
      'application/x-punchlist-cited': '{"text":"  cited  ","sources":[]}',
      'text/plain': '  plain  ',
      'text/html': '<b>formatted</b>',
    };
    expect(editorText(capturePaste(box, types))).toBe('  cited  ');
    types['application/x-punchlist-cited'] = '{"text":"incomplete"}';
    expect(editorText(capturePaste(box, types))).toBe('  plain  ');
  });

  it.each([
    ['a literal opening bracket', '[see schedule]', 1, 1, '['],
    ['an unfinished number', '[1 left open', 2, 1, '[1'],
    ['an out-of-range number', '[999] in the schedule', 3, 1, '[99'],
    ['a number with no sources', '[1] in the schedule', 2, 0, '[1'],
    ['a partial citation', 'See[1] for the source', 5, 1, 'See'],
    ['a whole citation', 'See[1] for the source', 6, 1, 'See[1]'],
    ['a whole grapheme', '[👍🏽 later', 3, 1, '['],
  ])('fits a paste at the limit with %s', async (_name, pasted, room, sourceCount, expected) => {
    const sources = sourceCount ? [source('Facility agreement.pdf')] : [];
    const { box } = await mount(atLimit(room), sources);
    const inserted = capturePaste(box, { 'text/plain': pasted });
    expect(editorText(inserted)).toBe(expected);
    expect(Boolean(inserted.querySelector('.ctag'))).toBe(expected === 'See[1]');
  });

  it('numbers a copied citation for this finding, and cuts it whole or not at all', async () => {
    const shared = source('Facility agreement.pdf');
    const clip = JSON.stringify({ text: 'See[1] in the facility agreement.', sources: [shared] });
    for (const [room, text, marker] of [[6, 'See[2]', '[2]'], [5, 'See', undefined]] as const) {
      const { box } = await mount(atLimit(room), [source('Fee letter.pdf'), shared]);
      const inserted = capturePaste(box, { 'application/x-punchlist-cited': clip });
      expect(editorText(inserted)).toBe(text);
      expect(inserted.querySelector<HTMLElement>('.ctag')?.dataset.marker).toBe(marker);
    }
  });

  it('reads a copied bracketed number as this finding would on reopening: a citation is never cut in two', async () => {
    const clip = JSON.stringify({ text: '[1] in the compliance schedule.', sources: [] });
    const { box } = await mount(atLimit(2), [source('Facility agreement.pdf')]);
    expect(editorText(capturePaste(box, { 'application/x-punchlist-cited': clip }))).toBe('');
    const bare = await mount(atLimit(2), []);
    expect(editorText(capturePaste(bare.box, { 'application/x-punchlist-cited': clip }))).toBe('[1');
  });
});
