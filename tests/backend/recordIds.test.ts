import { describe, expect, it } from 'vitest';
import {
  citedDocs, docHandle, docsUnusable, documentHandlesIn, idsNotGiven, namesOnlyShown, recordIdsIn, sentAs, unknownIds,
  uniqueDisplayedPath, unknownInPairs, unsentCitations, unshownIdsReason, unshownPairsReason,
} from '../../src/backend/recordIds';
import { recoveredId } from '../../src/domain/recovered';
import { displayedPathFixtures } from './fixtures/displayedPaths';
import { escapeRegExp } from './reviewKit';

const ULID = '01HZX3K9Q4V7M2B5N8C1D6E0FG';
const HEX = 'a1b2c3d4e5f60718293a4b5c';
const doc = `doc_${HEX}`;
const finding = `f_${ULID}`;
const item = `i_${HEX}`;
const question = `q_${ULID}`;

describe('recordIdsIn', () => {
  it('finds a finding, document, checklist item and question id in prose, each once', () => {
    const text = `See ${finding}, ${doc}, ${item} and ${question}; again ${doc}.`;
    expect(recordIdsIn(text)).toEqual([finding, doc, item, question]);
  });

  it('finds nothing in "R1.2 billion" or "D2 road"', () => {
    expect(recordIdsIn('R1.2 billion for the D2 road')).toEqual([]);
  });

  it('does not match a document id in the wrong case', () => {
    expect(recordIdsIn(`DOC_${HEX.toUpperCase()}`)).toEqual([]);
  });
});

describe('namesOnlyShown', () => {
  it('accepts prose naming only shown ids and rejects one that changed a character', () => {
    expect(namesOnlyShown(`In ${doc}.`, [doc])).toBe(true);
    expect(namesOnlyShown(`In doc_${HEX.slice(0, 23)}b.`, [doc])).toBe(false);
  });

  it('rejects a shown id of another kind and accepts prose with no ids', () => {
    expect(namesOnlyShown(`In ${finding}.`, [doc])).toBe(false);
    expect(namesOnlyShown('No ids here', [])).toBe(true);
  });
});

describe('unknownIds', () => {
  it('returns the values that were not shown, by exact equality', () => {
    expect(unknownIds(['f_X', finding], [finding])).toEqual(['f_X']);
    expect(unknownIds([`DOC_${HEX}`, doc], [doc])).toEqual([`DOC_${HEX}`]);
    expect(unknownIds([` ${doc}`, 5, undefined], [doc])).toEqual([` ${doc}`, 5, undefined]);
  });
});

describe('unknownInPairs (#1162)', () => {
  const firsts = [finding, item];
  const rests = [doc];

  it('takes pairs, and a first id alone, each side exactly one shown to it', () => {
    expect(unknownInPairs([`${finding} ${doc}`, `${item} ${doc}`, finding], firsts, rests)).toEqual([]);
  });

  it('returns each side not shown on its own side, and any value that is not text', () => {
    const swapped = `${doc} ${finding}`;
    expect(unknownInPairs([swapped, 'F2 N3', `${finding}  ${doc}`, 7], firsts, rests))
      .toEqual([doc, finding, 'F2', 'N3', '', 7]);
  });
});

describe('documents by their permanent id (#1162)', () => {
  const rec = (docId: string, name: string) => ({ docId, hash: 'h', name, folder: 'vdr', rel: name, size: 1 });
  const where = (r: { rel: string }) => `vdr/${r.rel}`;
  const fa = { dealId: 'd_1', rec: rec(doc, 'Credit Agreement.pdf') };
  const copy = { dealId: 'd_2', rec: rec(doc, 'Credit Agreement.pdf') };

  it('names a document by its docId, or by deal and docId in a prompt that spans deals', () => {
    expect(docHandle(fa, false)).toBe(doc);
    expect(docHandle(fa, true)).toBe(`d_1/${doc}`);
  });

  it('extracts deal-qualified handles using the persisted deal ID format', () => {
    const dealId = `d_${ULID}`;
    const dealIds = [dealId, recoveredId(dealId, 'local')];
    for (const id of dealIds) {
      const handle = docHandle({ ...fa, dealId: id }, true);
      expect(documentHandlesIn(`(id: ${handle})`)).toEqual([handle]);
    }
    expect(documentHandlesIn(`drafts/${doc}.pdf`)).toEqual([doc]);
  });

  it('rejects a wrong deal qualifier even when the document ID was attached', () => {
    const attached = { ...fa, dealId: `d_${ULID}` };
    const check = docsUnusable([attached], true, ['text'], where);
    const mention = (named: string) => check(JSON.stringify({ text: `See ${named}.` }));
    const wrong = `d_${ULID.slice(0, -1)}Z/${doc}`;
    expect(mention(docHandle(attached, true))).toBe(false);
    expect(mention(doc)).toBe(false);
    expect(mention(wrong)).toContain(wrong);
  });

  it('allows mentioning the listed deal-qualified handle but rejects it as a citation', () => {
    const handle = docHandle({ ...fa, dealId: `d_${ULID}` }, true);
    const check = docsUnusable([], true, ['text', 'sources'], where, [], [], [handle]);
    const mention = (named: string) => check(JSON.stringify({ text: `See ${named}.` }));
    expect(mention(handle)).toBe(false);
    expect(mention(`d_${ULID.slice(0, -1)}Z/${doc}`)).toContain('which you were not given');
    expect(mention(doc)).toContain('which you were not given');
    expect(check(JSON.stringify({ sources: [{ doc: handle }] }))).toContain('which you were not given');
  });

  it('finds the documents a reply cites, at any depth, under "doc" or "document"', () => {
    const reply = { sources: [{ doc: 'a' }], items: [{ where: [{ document: 'b' }], sources: [{ doc: 3 }] }] };
    expect(citedDocs(reply)).toEqual(['a', 'b', 3]);
    expect(citedDocs(null)).toEqual([]);
  });

  it('takes a citation by its id, exactly, or by its whole path', () => {
    expect(sentAs(doc, [fa], where)).toBe(fa);
    expect(sentAs(`d_2/${doc}`, [fa, copy], where)).toBe(copy);
    expect(sentAs(doc.toUpperCase(), [fa], where)).toBeUndefined();
    expect(sentAs('vdr/Credit Agreement.pdf', [fa], where)).toBe(fa);
    expect(sentAs('D1', [fa], where)).toBeUndefined();
  });

  it('unwraps quotes in citations but accepts brackets only as part of a literal label', () => {
    const names = displayedPathFixtures('Québec');
    const sent = names.map((name, index) => ({ dealId: 'd_1', rec: rec(`doc_${index}`, name) }));
    const selected = sent.at(-1)!;
    const label = where(selected.rec);
    expect(sentAs(` "${label.toUpperCase()}" `, sent, where)).toBe(selected);
    expect(sentAs(`[${label}]`, sent, where)).toBeUndefined();
    const bracketed = { dealId: 'd_1', rec: rec(doc, `[${selected.rec.name}]`) };
    expect(sentAs(where(bracketed.rec), [...sent, bracketed], where)).toBe(bracketed);
  });

  it('keeps a trailing apostrophe in a displayed attachment path', () => {
    const path = "Attachments/Side letter.pdf'";
    const attachment = { dealId: 'd_1', rec: rec(doc, path) };
    const where = (r: { name: string }) => r.name;
    expect(sentAs(path, [attachment], where)).toBe(attachment);
    expect(unsentCitations({ sources: [{ doc: path }] }, [attachment], false, where)).toEqual([]);
  });

  it('never takes a citation by a bare file name, even when only one document has it', () => {
    expect(sentAs('Credit Agreement.pdf', [fa], where)).toBeUndefined();
    expect(sentAs('credit agreement.PDF', [fa], where)).toBeUndefined();
  });

  it('a reply cites only documents it was given, by the id it was shown or a path', () => {
    const unsent = (named: string, acrossDeals = false) =>
      unsentCitations({ sources: [{ doc: named }] }, acrossDeals ? [fa, copy] : [fa], acrossDeals, where);
    const short = `doc_${HEX.slice(0, 23)}`;
    expect(unsent(doc)).toEqual([]);
    expect(unsent('vdr/Credit Agreement.pdf')).toEqual([]);
    expect(unsent('Credit Agreement.pdf')).toEqual(['Credit Agreement.pdf']);
    expect(unsent(short)).toEqual([short]);
    expect(unsent(doc, true)).toEqual([doc]);
    expect(unsent(`d_2/${doc}`, true)).toEqual([]);
  });
});

describe('the reason a retry gives for ids it was not given (#1665)', () => {
  const other = `q_${ULID.slice(0, 25)}Z`;
  it('names each id the reply used that it was not shown, once, as written', () => {
    const reason = unshownIdsReason(`${other} and ${other} and ${finding}`, [question]);
    expect(reason).toContain(other);
    expect(reason).toContain(finding);
    expect((String(reason).match(new RegExp(other, 'g')) ?? []).length).toBe(1);
  });
  it('names a value that is not an id, as JSON when it is not text', () => {
    const reason = unshownIdsReason('{}', [question], ['Q3', 7, null, question]);
    expect(reason).toContain('"Q3"');
    expect(reason).toContain('7');
    expect(reason).toContain('null');
    expect(String(reason).split('which you were not given')[0]).not.toContain(question);
  });
  it('is false when every id was shown', () => {
    expect(unshownIdsReason(`See ${question}`, [question], [question])).toBe(false);
  });
  it('at deal scale names only the few bad ids among two thousand shown', () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `q_${String(i).padStart(26, '0')}`);
    const bad = ['q_X', 'q_Y', 'q_Z'];
    const reason = unshownIdsReason('{}', ids, [...ids.slice(0, 100), ...bad]);
    expect(reason).toContain('"q_X"');
    expect(reason).toContain('"q_Z"');
    expect(String(reason).length).toBeLessThan(400);
  });
  it('names the side of an id pair that was not shown', () => {
    const pair = `${finding} ${doc}`;
    expect(unshownPairsReason('{}', [finding], [`${finding} ${item}`, pair], [finding], [doc])).toContain(item);
    expect(unshownPairsReason('{}', [finding], [pair], [finding], [doc])).toBe(false);
  });
  it('lists the citations a reply gave that it was not given', () => {
    const rec = { docId: doc, hash: 'h', name: 'FA.pdf', folder: 'vdr', rel: 'FA.pdf', size: 1 };
    const sent = [{ dealId: 'd_1', rec }];
    const reply = { sources: [{ doc }, { doc: 'D1' }, { doc: 4 }] };
    expect(unsentCitations(reply, sent, false, (r) => r.rel)).toEqual(['D1', 4]);
  });
});

describe('docsUnusable (#1162)', () => {
  const fa = { dealId: 'd_1', rec: { docId: doc, hash: 'h', name: 'FA.pdf', folder: 'vdr', rel: 'FA.pdf', size: 1 } };
  const check = docsUnusable([fa], false, ['text'], (r) => r.rel, [question]);
  it('takes a reply that cites and names only what it was shown', () => {
    expect(check(JSON.stringify({ text: `Per ${question} and ${doc}.`, sources: [{ doc, page: 1 }] }))).toBe(false);
  });
  it('allows a document ID shown in the prompt as prose but cannot cite it', () => {
    const validate = docsUnusable([], false, ['text', 'sources'], (r) => r.rel, [doc]);
    expect(validate(JSON.stringify({ text: `See ${doc}.` }))).toBe(false);
    expect(validate(JSON.stringify({ sources: [{ doc }] }))).toContain(doc);
  });
  it('without `shown`, looks in its words only for document ids', () => {
    const docsOnly = docsUnusable([fa], false, ['text'], (r) => r.rel);
    expect(docsOnly(JSON.stringify({ text: `Per ${finding}.`, sources: [] }))).toBe(false);
    const other = `doc_${HEX.replace(/a/g, 'b')}`;
    expect(docsOnly(JSON.stringify({ text: `Per ${other}.`, sources: [] }))).toContain(other);
  });
  it('refuses one naming an id it was not shown in its words, or citing a document it was not given', () => {
    expect(check(JSON.stringify({ text: `Per ${finding}.`, sources: [] }))).toContain(finding);
    expect(check(JSON.stringify({ text: 'So. [^1]', sources: [{ doc: 'D1', page: 1 }] }))).toContain('"D1"');
  });
});

describe('escapeRegExp, for the test stand-ins that find a listed document by its name', () => {
  it('matches a name literally, backslashes and brackets included', () => {
    const name = 'Term (final) [v2] C:\\dir\\a+b.pdf';
    expect(new RegExp(`^${escapeRegExp(name)}$`).test(name)).toBe(true);
    expect(new RegExp(escapeRegExp('a\\')).test('a\\')).toBe(true);
  });
});

describe('idsNotGiven quotes', () => {
  it('long values that share their first 100 characters are each quoted whole', () => {
    const shared = 'x'.repeat(100);
    const said = idsNotGiven([`${shared}-one`, `${shared}-two`]) as string;
    expect(said).toContain(`"${shared}-one", "${shared}-two"`);
    expect(said).not.toContain('…');
  });

  it('a long object a reply put where an id belongs is quoted whole too', () => {
    const object = { id: 'y'.repeat(150) };
    expect(idsNotGiven([object]) as string).toContain(JSON.stringify(object));
  });

  it('a value with a Unicode line separator stays on one line', () => {
    const said = idsNotGiven(['a\u2028b']) as string;
    expect(said).not.toContain('\u2028');
    expect(said).toContain('"a\\u2028b"');
    expect(idsNotGiven(['a\u0085b']) as string).toContain('"a\\u0085b"');
  });
});

it('prefers a unique full label and never falls through an ambiguous full label', () => {
  const paths = displayedPathFixtures('Québec');
  const selected = paths.at(-1)!;
  const bracketed = `[${selected}]`;
  const quoted = `"${selected}"`;
  const labels = [...paths, bracketed, bracketed.toUpperCase(), quoted];
  const lookup = (exact: string, unwrapped = exact) =>
    uniqueDisplayedPath(labels, (label) => label, exact, unwrapped);
  expect(lookup(bracketed, selected)).toBeUndefined();
  expect(lookup(quoted, selected)).toBe(quoted);
  expect(lookup(`'${selected.toUpperCase()}'`, selected.toUpperCase())).toBe(selected);
  expect(lookup(selected.replace('Québec', 'Quebec'))).toBeUndefined();
  expect(lookup(selected.replace('  ', ' '))).toBeUndefined();
});

describe('checking IDs in a 2,000-document prompt', () => {
  const ids = Array.from({ length: 2000 }, (_, index) => `doc_${index.toString(16).padStart(24, '0')}`);
  const prose = ids.join(' ');
  const pairs = ids.map((id) => `${id} ${question}`);

  it.each([
    ['prose', (shown: string[]) => namesOnlyShown(prose, shown), true],
    ['values', (shown: string[]) => unknownIds(ids, shown), []],
    ['pairs', (shown: string[]) => unknownInPairs(pairs, shown, [question]), []],
    ['prose and values', (shown: string[]) => unshownIdsReason(prose, shown, ids), false],
    ['prose and pairs', (shown: string[]) => unshownPairsReason(prose, shown, [], [], []), false],
  ] as const)('reads each shown handle once when checking %s', (_kind, check, expected) => {
    let reads = 0;
    const shown = new Proxy(ids, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(check(shown)).toEqual(expected);
    expect(reads).toBe(ids.length);
  });
});


it('reads each non-document handle once while validating a 2,000-question reply with citations', () => {
  const ids = Array.from({ length: 2000 }, (_, index) => `q_${String(index).padStart(26, '0')}`);
  let reads = 0;
  const shown = new Proxy(ids, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const check = docsUnusable([], false, ['text'], () => '', shown);
  expect(check(JSON.stringify({ text: ids.join(' '), sources: [] }))).toBe(false);
  expect(reads).toBe(ids.length);
});
