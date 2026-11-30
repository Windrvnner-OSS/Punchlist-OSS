// @vitest-environment node
// The check agent at the size of a real deal: the repo's 2,400-item checklist against a data room of about 1,000
// documents in deep folders, some in several drafts, with 100+ planted conflicts and five subjects with no document.
// The stand-in agent finds each item's subject by name and the stand-in standard model judges what it cites.
import { it, expect } from 'vitest';
import { setup, doc, val, deal, Mem, LISTED_ID, type Call } from './reviewKit';
import { dealList } from './dealList';
import { roomPath } from '../../src/backend/roomPath';

const { items: texts } = dealList();
const SUBJECT = /the (.+?)(?: has| is| may| runs| needs| was| does| survives| counterparty| co| matches| permit|$)/i;
const subjectOf = (text: string) => SUBJECT.exec(text)?.[1] ?? '';
const MISSING = [
  'decommissioning plan', 'ALTA survey', 'water rights', 'NERC registration', 'major maintenance reserve',
];
const subjects = [...new Set(texts.map(subjectOf))].filter(Boolean);
const present = subjects.filter((s) => !MISSING.some((m) => s.includes(m)));
const nameOf = (subject: string) => `${subject}.pdf`;
/** a subject's document, by its whole path in the data room: a document is read by id or path, never by name */
const pathOf = (subject: string) => roomPath(room.find((r) => r.name === nameOf(subject))!);
/** a document per subject four folders down, a second draft for every fourth, and filler documents around them */
const room = present.flatMap((s, i) => {
  const folder = `Deal/${String(i % 12).padStart(2, '0')} Section/Group ${i % 7}/${s}`;
  const drafts = i % 4 ? [] : [`${s} v2.pdf`];
  return [nameOf(s), ...drafts].map((name) => ({ name, folder }));
}).concat(Array.from({ length: 930 }, (_, i) => ({ name: `Filler ${i}.pdf`, folder: `Deal/Filler/Box ${i % 40}` })))
  .map((d, i) => doc(i + 1, d.name, {
    rel: `${d.folder}/${d.name}`, words: d.name.toLowerCase().split(/\W+/).filter(Boolean),
  }));
const items = texts.map((text, i) => ({ id: `c${i + 1}`, text }));
const hasDoc = (text: string) => present.includes(subjectOf(text));
/** every 15th item that has a document is planted as a conflict */
const planted = new Set(items.filter((it, i) => hasDoc(it.text) && i % 15 === 5).map((it) => it.id));

/**
 * finds each item's subject by name, reads what it found, and cites it; a planted item is called a finding, for the
 * standard model to settle, an item with no document is a gap
 */
function agent() {
  let batch: { id: string; text: string }[] = [];
  return (c: Call) => {
    const turn = +/This is turn (\d+) of/.exec(c.prompt)![1];
    if (turn === 1) batch = [...c.prompt.matchAll(/^(c\d+): (.*)$/gm)].map((m) => ({ id: m[1], text: m[2] }));
    if (turn <= batch.length) return { tool: 'find', query: subjectOf(batch[turn - 1].text) };
    const wanted = [...new Set(batch.filter((it) => hasDoc(it.text)).map((it) => pathOf(subjectOf(it.text))))];
    if (turn === batch.length + 1 && wanted.length) return { tool: 'read', docs: wanted };
    const listed = new RegExp(`^(${LISTED_ID}): (?:.*/)?([^/\\n]*?)(?: \\(\\d+ pages\\))?$`, 'gm');
    const opened = new Map([...c.prompt.matchAll(listed)]
      .map((m) => [m[2], m[1]]));
    return { items: batch.map((it) => {
      const id = opened.get(nameOf(subjectOf(it.text)));
      const result = planted.has(it.id) ? 'finding' : 'ok';
      return id ? { id: it.id, result, where: [{ doc: id, page: 1, quote: 'As the item requires.' }] }
        : { id: it.id, result: 'gap', need: subjectOf(it.text) };
    }) };
  };
}

/** the standard model: a planted item is a conflict on the document it was given, the rest are satisfied */
const standard = (c: Call) => ({ items: [...c.prompt.matchAll(/^(c\d+): (.*)$/gm)].map((m) => {
  const subject = subjectOf(m[2]).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const doc = new RegExp(`^(${LISTED_ID}): (?:.*/)?${subject}\\.pdf`, 'm')
    .exec(c.prompt)?.[1];
  const where = [{ doc, page: 2, quote: 'As the item requires.' }];
  return planted.has(m[1])
    ? {
      id: m[1], result: 'finding', title: `${m[2]} differs`, workstream: 'Legal', body: ['It differs. [1]'],
      sources: where,
    }
    : { id: m[1], result: 'ok', where };
}) });

it('2,400 items, 1,000 documents: one outcome per item, conflicts are findings, missing subjects gaps', async () => {
  const s = setup(standard, { d1: room }, {
    shared: new Mem(), installId: 'pc', agent: agent(), checklist: () => ({ broad: items, product: [], sector: [] }),
  } as never);
  await deal(s.repo);
  const t = performance.now();
  val(await s.ai.firstPass('d1'));
  const ms = performance.now() - t;
  const rows = val(await s.ai.checklist('d1'));
  expect(rows).toHaveLength(items.length);
  expect(new Set(rows.map((r) => r.id)).size).toBe(items.length);
  expect(planted.size).toBeGreaterThan(100);
  for (const r of rows) {
    if (!hasDoc(r.text)) {
      expect(r.result).toBe('gap');
      expect(r.searched?.length).toBeGreaterThan(0);
      continue;
    }
    expect(r.result).toBe(planted.has(r.id) ? 'finding' : 'satisfied');
    if (r.result === 'satisfied') expect(r.sources?.length).toBeGreaterThan(0);
  }
  expect(rows.filter((r) => r.result === 'finding')).toHaveLength(planted.size);
  expect(ms).toBeLessThan(180_000);
}, 300_000);
