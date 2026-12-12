import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { markedAgainst } from './comparisonFixture';
// A check while a folder of the data room may not be opened by this person: the check agent never sees, finds or cites
// a document in it, and an item whose search could only have been answered there waits, naming the folder, while the
// rest are checked. A folder that does not answer (a drive that dropped) holds back only the items that need its file.
import { withEvidenceDocs } from './evidenceDocsKit';
import { quotedPage } from './citedReplyKit';
import { describe, it, expect, vi } from 'vitest';
import { setup, doc, val, deal, Mem, OK, LISTED_ID, runState, type Call, recordMatches } from './reviewKit';
import type { AiDocs } from '../../src/backend/ai';
import type { DocRecord } from '../../src/backend/documents';
import type { LinkRead } from '../../src/backend/familyLinks';
import { roomPath } from '../../src/backend/roomPath';
import { familyLinkId } from '../../src/domain/familyLink';

vi.setConfig(processDeadlines('testTimeout'));

// The control file's `limits.modelAtOnce`: one test below needs the runs of a check to go one after another.
const setting = vi.hoisted(() => ({ atOnce: 4 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get modelAtOnce() { return setting.atOnce; } };
  return { ...actual, control: { ...actual.control, limits } };
});

/** a document in "Legal", the folder this person may not open, in an open one, or on a drive that dropped */
const at = (folder: string) => (n: number, name: string, extra: Partial<DocRecord> = {}) =>
  doc(n, name, { rel: `${folder}/${name}`, words: [name.split(/[ .]/)[0].toLowerCase()], ...extra });
const SHUT = at('Legal');
const OPEN = at('Open');
const DROP = at('Drive');
const FOLDER = 'The folder Legal could not be opened on this PC.';

/**
 * The stand-in agent: for each item it finds the first word of the document it wants, reads every wanted document, and
 * cites the ones it was given; an item with none is a gap. `want` says which documents an item's words call for.
 */
function agentOf(want: (text: string) => string[], DOCS: DocRecord[], onAnswer?: () => void) {
  /** a wanted document by its whole path: a document is read by id or path, never by name */
  const pathOf = (name: string) => roomPath(DOCS.find((r) => r.name === name)!);
  const itemsOf = runState((c: Call) => /This is turn 1 of/.test(c.prompt)
    ? recordMatches(c.prompt).map((m) => ({ id: m[1], text: m[2] })) : undefined);
  return (c: Call) => {
    const turn = +/This is turn (\d+) of/.exec(c.prompt)![1];
    const items = itemsOf(c)!;
    const first = (it: { text: string }) => want(it.text)[0].replace(/\.\w+$/, '');
    if (turn <= items.length) return { tool: 'find', query: first(items[turn - 1]) };
    if (turn === items.length + 1) return { tool: 'read', docs: items.flatMap((it) => want(it.text).map(pathOf)) };
    const listed = new RegExp(`^(${LISTED_ID}): (?:.*/)?([^/\\n]*?)(?: \\(\\d+ pages\\))?$`, 'gm');
    const opened = new Map([...c.prompt.matchAll(listed)]
      .map((m) => [m[2], m[1]]));
    onAnswer?.();                                                   // the agent's first answer ends the first run
    return { items: items.map((it) => {
      const given = want(it.text).flatMap((name) => (opened.has(name) ? [opened.get(name)!] : []));
      return given.length
        ? { id: it.id, result: 'ok', where: given.map((d) => quotedPage(d, 1, 'As the item requires.')) }
        : { id: it.id, result: 'gap' };
    }) };
  };
}

/** a deal whose documents are readable where `readable` says, with `shut` naming the folder a closed one is in */
function kit(DOCS: DocRecord[], items: string[], want: (text: string) => string[],
  o: {
    readable?: (r: DocRecord) => boolean;
    closed?: (r: DocRecord) => boolean;
    onAnswer?: () => void;
    links?: LinkRead[];
  } = {}) {
  const folder = (id: string) => DOCS.find((r) => r.docId === id)!.rel.split('/')[0];
  const readable = o.readable ?? ((r: DocRecord) => r.rel.startsWith('Open/'));
  const closed = o.closed ?? ((r: DocRecord) => r.rel.startsWith('Legal/'));
  const docs: AiDocs = withEvidenceDocs({
    attachedRoom: () => 'Attachments', records: () => DOCS,
    wanted: async (_d, ids) => DOCS.filter((r) => ids.includes(r.docId) && readable(r))
      .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })),
    away: (_d, ids) => ids,                                         // of those not sent, every one that has not left
    shut: (_d, ids) => new Map(ids.filter((id) => closed(DOCS.find((r) => r.docId === id)!))
      .map((id) => [id, folder(id)])),
  });
  // the standard model settles each item on the document its first word names
  const script = (c: Call) => ({ items: recordMatches(c.prompt).map((m) => {
    const id = new RegExp(`^(${LISTED_ID}): (?:.*/)?${m[2].split(' ')[0]}\\.`, 'm').exec(c.prompt)?.[1];
    const where = [{ doc: id, page: 1, quote: 'As the item requires.' }];
    return { id: m[1], ...(id ? { result: 'ok', where } : OK(c)) };
  }) });
  return setup(script, { d1: DOCS }, {
    shared: new Mem(), installId: 'pc', docs, agent: agentOf(want, DOCS, o.onAnswer),
    linksNow: () => o.links ?? [],
    checklist: () => ({ broad: items.map((text, i) => ({ id: `c${i + 1}`, text })), product: [], sector: [] }),
  } as never);
}
const results = async (s: ReturnType<typeof kit>) =>
  val(await s.ai.checklist('d1')).map((r) => [r.id, r.result, ...(r.result === 'unsettled' ? [r.why] : [])]);
/** each item wants the file named by its first word */
const named = (text: string) => [`${text.split(' ')[0]}.pdf`];

function storedChoice(docId: string, current: boolean): LinkRead {
  const dealId = 'd_00000000000000000000000000';
  const at = '2026-01-01T00:00:00.000Z';
  return {
    inConflict: false,
    link: {
      id: familyLinkId(dealId, docId), dealId, docId, mode: 'auto', family: null, current,
      rev: 1, createdAt: at, updatedAt: at,
    },
  };
}

describe('a check while a folder may not be opened by this person', () => {
  it('an item whose documents are in the closed folder waits, naming it; the others are checked', async () => {
    const DOCS = [SHUT(1, 'PPA.pdf'), OPEN(2, 'Datum.pdf'), OPEN(3, 'Coho.pdf')];
    const s = kit(DOCS, ['Datum is signed', 'Coho is signed', 'PPA term is 20 years'], named);
    await deal(s.repo); val(await s.ai.firstPass('d1'));
    expect(await results(s)).toEqual([['c1', 'satisfied'], ['c2', 'satisfied'], ['c3', 'unsettled', FOLDER]]);
    for (const c of s.calls) expect(c.files.map((f) => f.name).join(' ')).not.toContain('PPA');
  });

  it('a blackline whose clean draft is closed is out of reach too: it is never found, read or sent', async () => {
    const current = SHUT(1, 'PPA.docx', { rel: 'Legal/Drafts/2026-04-15/PPA.docx' });
    const drafts = Array.from({ length: 120 }, (_, index) => [1, 2].map((version) =>
      OPEN(100 + 2 * index + version, `Portfolio ${index} v${version}.pdf`))).flat();
    const room = Array.from({ length: 1_760 }, (_, index) => OPEN(1_000 + index, `Parcel ${index}.pdf`));
    const DOCS = [
      current,
      SHUT(5, 'PPA.docx', { rel: 'Legal/Drafts/2026-03-01/PPA.docx' }),
      OPEN(2, 'PPA blackline to PPA v1.pdf'), OPEN(3, 'Datum.pdf'),
      ...drafts, ...room,
    ];
    Object.assign(DOCS[2], markedAgainst(current));
    const wants = (t: string) => (t.startsWith('PPA') ? ['PPA blackline to PPA v1.pdf'] : named(t));
    const links = [storedChoice(current.docId, true), ...drafts.slice(0, 150).map((r) => storedChoice(r.docId, false))];
    const s = kit(DOCS, ['PPA is signed', 'Datum is signed'], wants, { links });
    await deal(s.repo); val(await s.ai.firstPass('d1'));
    expect(await results(s)).toEqual([['c1', 'unsettled', FOLDER], ['c2', 'satisfied']]);
    for (const c of s.calls) expect(c.files.map((f) => f.name).join(' ')).not.toContain('blackline');
  });

  it('an item satisfied on a document that is now in a closed folder waits, naming it, on the next check', async () => {
    let shut = false; const DOCS = [SHUT(1, 'PPA.pdf'), OPEN(2, 'Datum.pdf')];
    const s = kit(DOCS, ['PPA is signed', 'Datum is signed'], named, {
      readable: (r) => r.rel.startsWith('Open/') || !shut, closed: (r) => shut && r.rel.startsWith('Legal/') });
    await deal(s.repo); val(await s.ai.firstPass('d1'));
    expect((await results(s)).map((r) => r[1])).toEqual(['satisfied', 'satisfied']);
    shut = true; val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(await results(s)).toEqual([['c1', 'unsettled', FOLDER], ['c2', 'satisfied']]);
  });

  it('a drive that drops holds back only the items whose documents include its file, naming the file', async () => {
    const DOCS = [DROP(1, 'Drop.pdf'), OPEN(2, 'Datum.pdf'), OPEN(3, 'Coho.pdf')];
    const s = kit(DOCS, ['Datum is signed', 'Drop is signed', 'Coho is signed'], named);
    await deal(s.repo); val(await s.ai.firstPass('d1'));
    const rows = await results(s);
    expect(rows.map((r) => r[1])).toEqual(['satisfied', 'unsettled', 'satisfied']);
    expect(String(rows[1][2])).toMatch(/: Drop\.pdf\.$/);
  });

  it('a folder that opens again part-way through a check holds nothing back from then on', async () => {
    // the runs go one after another here: a run that begins after the folder opened is not held by it
    setting.atOnce = 1;
    let closedNow = true;
    const DOCS = [SHUT(1, 'PPA.pdf'), ...Array.from({ length: 5 }, (_, i) => OPEN(i + 2, `Doc${i}.pdf`))];
    const items = [
      'Doc0 is signed', 'PPA term is 20 years', 'Doc1 is signed', 'Doc2 is signed', 'PPA tariff is fixed',
      'Doc3 is signed',
    ];
    const s = kit(DOCS, items, named, {
      readable: (r) => r.rel.startsWith('Open/') || !closedNow,
      closed: (r) => closedNow && r.rel.startsWith('Legal/'),
      onAnswer: () => { closedNow = false; },
    });
    await deal(s.repo);
    // the first four items are one run; the folder opens as the check agent first answers them, so the next run is
    // not held. PPA term (c2) was held by that first run: a held gap is flagged, so the check searches it again,
    // now in the open folder, and it is satisfied; nothing else is searched twice
    val(await s.ai.firstPass('d1'));
    expect(await results(s)).toEqual([
      ['c1', 'satisfied'], ['c2', 'satisfied'], ['c3', 'satisfied'], ['c4', 'satisfied'], ['c5', 'satisfied'],
      ['c6', 'satisfied'],
    ]);
    const runs = s.agentCalls.filter((c) => /This is turn 1 of/.test(c.prompt))
      .map((c) => recordMatches(c.prompt).map((m) => m[1]).join(' '));
    expect(runs).toEqual(['c1 c2 c3 c4', 'c5 c6', 'c2']);
    setting.atOnce = 4;
  });

  it('a folder that opens during the first run holds back none of the runs that go together after it', async () => {
    // the first run is asked alone, so the folder it opens is open for the runs that follow: the same runs as one at
    // a time (#1996)
    setting.atOnce = 4;
    let closedNow = true;
    const DOCS = [SHUT(1, 'PPA.pdf'), ...Array.from({ length: 5 }, (_, i) => OPEN(i + 2, `Doc${i}.pdf`))];
    const items = [
      'Doc0 is signed', 'PPA term is 20 years', 'Doc1 is signed', 'Doc2 is signed', 'PPA tariff is fixed',
      'Doc3 is signed',
    ];
    const s = kit(DOCS, items, named, {
      readable: (r) => r.rel.startsWith('Open/') || !closedNow,
      closed: (r) => closedNow && r.rel.startsWith('Legal/'),
      onAnswer: () => { closedNow = false; },
    });
    await deal(s.repo);
    // the first four items are one run; the folder opens as the check agent first answers them, so the next run is
    // not held. PPA term (c2) was held by that first run: a held gap is flagged, so the check searches it again,
    // now in the open folder, and it is satisfied; nothing else is searched twice
    val(await s.ai.firstPass('d1'));
    expect(await results(s)).toEqual([
      ['c1', 'satisfied'], ['c2', 'satisfied'], ['c3', 'satisfied'], ['c4', 'satisfied'], ['c5', 'satisfied'],
      ['c6', 'satisfied'],
    ]);
    const runs = s.agentCalls.filter((c) => /This is turn 1 of/.test(c.prompt))
      .map((c) => recordMatches(c.prompt).map((m) => m[1]).join(' '));
    expect(runs).toEqual(['c1 c2 c3 c4', 'c5 c6', 'c2']);
  });
});
