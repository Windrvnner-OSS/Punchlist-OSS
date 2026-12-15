import { fenced } from './fence';
import { describe, expect, it } from 'vitest';
import { CallScope, TurnReads, inCallScope } from '../../src/backend/agentCalls';
import { readJson } from '../../src/backend/lenient';
import { AgentRun, withPlaces } from '../../src/backend/agentRun';
import { KeptConversation } from '../../src/backend/agentTalk';
import type { AgentKit, Run } from '../../src/backend/agentKit';
import type { DocRecord } from '../../src/backend/documents';
import { docsUnusable, pathWithHandle } from '../../src/backend/recordIds';
import { displayedPathFixtures } from './fixtures/displayedPaths';
import { doc, NOT_GIVEN } from './reviewKit';
import type { Preparation } from '../../src/backend/presentSources';

/** a read as a loop makes it: inside the scope of its call, which holds what the read declined */
const readInCall = (run: AgentRun, names: string[], width: number) =>
  inCallScope(new CallScope(), () => run.read(names, width));

/** a run over one deal whose documents have these names, with only what the read tool uses */
function runOver(names: string[]) {
  const recs = names.map((name, i) => ({ docId: `d${i}`, name, pages: 1 }));
  const kit = { records: () => recs, where: (rec: { name: string }) => rec.name } as unknown as AgentKit;
  const question = { deals: ['deal'] } as never;
  const progress = { steps: [] } as never;
  return new AgentRun(kit, question, progress, { width: 8, searchPage: 25, chars: 375_000, limit: 750_000 });
}

describe('the read tool finds a document by the name it has', () => {
  it('removes Reviewed when preparation confirms the file is missing', () => {
    const selected = { dealId: 'deal', rec: { docId: 'd0', name: 'SPA.pdf', pages: 1 } as DocRecord };
    const progress: Run = { steps: [], t0: 0, stopped: false, toolStop: new AbortController() };
    const kit = {
      records: () => [selected.rec], where: (record: { name: string }) => record.name,
    } as unknown as AgentKit;
    const run = new AgentRun(kit, { deals: ['deal'] } as never, progress, {
      width: 8, searchPage: 25, chars: 375_000, limit: 750_000,
    });
    run.readDocs([selected], 8);
    const preparation: Preparation = {
      sources: [], listing: '', parts: [], missing: new Map([['deal/d0', 'SPA.pdf is missing.']]),
    };

    run.noteUnavailable(preparation, [selected], []);

    expect(progress.steps.map(({ text, result }) => [text, result])).toEqual([
      ['SPA.pdf is missing.', 'Not sent'],
    ]);
  });

  it.each([false, true])('keeps failed and deferred handles readable (with deal: %s)', (withDeal) => {
    const selected = doc(1, 'Attachments/SPA.pdf');
    const deferred = doc(2, 'Attachments/Letter.pdf');
    const unseen = doc(3, 'Attachments/Unseen.pdf');
    const where = (record: DocRecord) => record.name;
    const kit = { records: () => [selected, deferred, unseen], where } as unknown as AgentKit;
    const run = new AgentRun(kit, { deals: ['deal'], withDeal } as never, { steps: [] } as never,
      { width: 8, searchPage: 25, chars: 375_000, limit: 750_000 });
    const keys = ['tool', 'text'];
    const handle = (record: DocRecord) => withDeal ? `deal/${record.docId}` : record.docId;
    run.addToolResult('Read', readInCall(run, [selected.name], 8));
    run.confirmRead([]);
    expect(run.opened).toEqual([]);
    const check = docsUnusable(run.opened, withDeal, keys, where);
    const retry = (name: string) => check(run.textForIdCheck(JSON.stringify({ tool: 'read', docs: [name] }), keys));
    expect(run.ledger.entries[0].text).toContain(handle(selected));
    expect(retry(handle(selected))).toBe(false);
    const citation = JSON.stringify({ text: 'See [^1]', sources: [{ doc: handle(selected), page: 1 }] });
    expect(check(run.textForIdCheck(citation, keys))).toMatch(NOT_GIVEN);

    run.addToolResult('Read', readInCall(run, [handle(selected), deferred.name], 1));
    expect(run.whole.map((sent) => sent.rec.docId)).toEqual([selected.docId]);
    run.confirmRead([]);
    expect(run.ledger.entries[1].text).toContain(`Not attached: ${handle(deferred)}`);
    expect(retry(handle(deferred))).toBe(false);

    const unknown = handle(unseen).replace(/.$/, 'f');
    run.addToolResult('Read', readInCall(run, [unknown], 8));
    expect(run.ledger.entries[2].text).toMatch(fenced(unknown));
    expect(retry(unknown)).toMatch(NOT_GIVEN);
    expect(retry(handle(unseen))).toMatch(NOT_GIVEN);
  });

  it('accepts a formatted handle only after the tool result shows it', () => {
    const path = 'Attachments/SPA.pdf';
    const run = runOver([path, path]);
    const label = pathWithHandle(run.listedRef(path, { dealId: 'deal', rec: { docId: 'd1' } }));
    const reply = JSON.stringify({ tool: 'read', docs: ['d1'] });
    const keys = ['tool', 'text'];
    run.addToolResult('Read', 'Two files were unavailable.');
    expect(run.textForIdCheck(reply, keys)).toBe(reply);
    run.addToolResult('Read', `Unavailable: ${label}`);
    expect(JSON.parse(run.textForIdCheck(reply, keys))).toEqual({ tool: 'read', docs: [] });
  });

  it('strips a listed handle from a read call inside an in-line list of calls (8.T13)', () => {
    const path = 'Attachments/SPA.pdf';
    const run = runOver([path, path]);
    const label = pathWithHandle(run.listedRef(path, { dealId: 'deal', rec: { docId: 'd1' } }));
    const keys = ['tool', 'text'];
    const list = JSON.stringify([{ tool: 'find', query: 'spa' }, { tool: 'read', docs: ['d1'] }]);
    run.addToolResult('Read', `Unavailable: ${label}`);
    expect(readJson(run.textForIdCheck(list, keys), keys)).toEqual({
      tool: [{ tool: 'find', query: 'spa' }, { tool: 'read', docs: [] }],
    });
    const object = JSON.stringify({ tool: [{ tool: 'read', docs: ['d1'] }], notes: 'n' });
    expect(readJson(run.textForIdCheck(object, keys), keys)).toEqual({
      tool: [{ tool: 'read', docs: [] }], notes: 'n',
    });
  });

  it('finds a document whose own name starts and ends with a bracket', () => {
    const run = runOver(['[Draft] SPA.docx', '[Draft]']);
    expect(readInCall(run, ['[Draft]'], 5)).toBe('You asked to read d1.');
    expect(run.whole.map((s) => s.rec.name)).toEqual(['[Draft]']);
  });

  it('still takes off a quote or bracket the model wrapped around a name', () => {
    const run = runOver(['SPA.docx']);
    readInCall(run, ['"SPA.docx"'], 5);
    expect(run.whole.map((s) => s.rec.name)).toEqual(['SPA.docx']);
  });

  it('says which name it did not find, without the wrapping', () => {
    expect(readInCall(runOver(['SPA.docx']), ['[Lease.pdf]'], 5)).toMatch(fenced('Lease.pdf'));
  });
});

describe('a turn\'s second read stays within the turn\'s attachment width', () => {
  it('attaches nothing more once the width is used, and names the document as not attached', () => {
    const run = runOver(['SPA.docx', 'Lease.pdf']);
    const turn = new TurnReads();
    const read = (name: string) => inCallScope(new CallScope(turn), () => run.read([name], 1));
    read('SPA.docx');
    const second = read('Lease.pdf');
    expect(run.whole.map((s) => s.rec.name)).toEqual(['SPA.docx']);
    expect(second).toContain('No document was attached.');
    expect(second).toContain('Not attached: d1');
  });
});

/** a run over one deal: `count` documents, every third a blackline whose clean draft is the document after it */
function runWithBlacklines(count: number, width = 8) {
  const recs = Array.from({ length: count }, (_, i) => ({ docId: `d${i}`, name: `Doc ${i}.pdf`, pages: 1 }));
  const cleans = new Map(recs.flatMap((r, i) => (i % 3 === 0 && recs[i + 1] ? [[r.docId, recs[i + 1]] as const] : [])));
  const kit = {
    records: () => recs,
    where: (rec: { name: string }) => rec.name,
    cleanDrafts: () => cleans,
  } as unknown as AgentKit;
  const run = new AgentRun(kit, { deals: ['deal'] } as never, { steps: [] } as never,
    { width, searchPage: 25, chars: 375_000, limit: 750_000 });
  return { run, recs, cleans };
}

describe('the read tool keeps a blackline with its clean draft and drops nothing silently (#1213)', () => {
  it('ends the batch before an overflowing pair, names what was left, and attaches it when asked again', () => {
    const { run, recs } = runWithBlacklines(24);
    // seven plain documents, then blackline d21, whose clean draft d22 would be the ninth
    const names = [2, 5, 8, 11, 14, 17, 20, 21].map((i) => recs[i].name);
    const notice = readInCall(run, names, 8);
    const attached = run.whole.map((s) => s.rec.name);
    expect(attached.length).toBeLessThanOrEqual(8);
    expect(attached).not.toContain(recs[21].name);
    expect(notice).toContain(`Not attached: ${recs[21].docId}`);
    expect(run.touched.size).toBe(run.whole.length);
    expect(run.opened.map((s) => s.rec.name).sort()).toEqual([...attached].sort());
    readInCall(run, [recs[21].docId], 8);
    expect(run.whole.map((s) => s.rec.name)).toEqual([recs[22].name, recs[21].name]);
  });

  it('reads 120 documents with 40 blacklines in batches that never split a pair and lose none', () => {
    const { run, recs, cleans } = runWithBlacklines(200);
    const wanted = recs.slice(0, 120).map((r) => r.name);
    const seen: string[] = [];
    let left = wanted;
    for (let guard = 0; left.length && guard < 200; guard++) {
      const notice = readInCall(run, left, 8);
      const batch = run.whole.map((s) => s.rec.docId);
      expect(batch.length).toBeLessThanOrEqual(8);
      for (const blackline of batch.filter((id) => cleans.has(id))) {
        expect(batch).toContain(cleans.get(blackline)!.docId);
      }
      seen.push(...batch);
      const named = notice.match(/Not attached: (.*?)\. Ask for/)?.[1];
      left = named ? named.split('; ') : [];
    }
    expect(left).toEqual([]);
    expect(wanted.every((n) => seen.includes(recs.find((r) => r.name === n)!.docId))).toBe(true);
  });

  it('attaches nothing and says so when no document is named', () => {
    expect(readInCall(runWithBlacklines(3).run, [], 8)).toContain('No document was attached');
  });

  it('counts only the attached of a person\'s given files as searched, and names the rest', () => {
    const { run, recs } = runWithBlacklines(40);
    const notice = run.readDocs(recs.slice(0, 12).map((rec) => ({ dealId: 'deal', rec: rec as DocRecord })), 8);
    expect(run.whole.length).toBeLessThanOrEqual(8);
    expect(run.touched.size).toBe(run.whole.length);
    expect(run.opened.length).toBe(run.whole.length);
    expect(notice).toContain('Not attached:');
  });

  it('attaches a pair alone when the width is one', () => {
    const { run, recs } = runWithBlacklines(6, 1);
    readInCall(run, [recs[0].name, recs[2].name], 1);
    expect(run.whole.map((s) => s.rec.name)).toEqual([recs[1].name, recs[0].name]);
  });
});

describe('the read tool re-asks for a document left out, by the id it was named by (#1213)', () => {
  it('reaches the second of two same-named documents in two deals', () => {
    const rec = (docId: string) => ({ docId, name: 'SPA.pdf', pages: 1 }) as DocRecord;
    const where = (r: { name: string }) => r.name;
    const kit = { records: (deal: string) => [rec(`${deal}1`)], where } as unknown as AgentKit;
    const run = new AgentRun(kit, { deals: ['a', 'b'] } as never, { steps: [] } as never,
      { width: 1, searchPage: 25, chars: 375_000, limit: 750_000 });
    const notice = run.readDocs([{ dealId: 'a', rec: rec('a1') }, { dealId: 'b', rec: rec('b1') }], 1);
    const id = notice.match(/Not attached: (.*?)\. Ask for/)![1];
    readInCall(run, [id], 1);
    expect(run.whole.map((s) => s.dealId)).toEqual(['b']);
  });
});

describe('the read tool declines a call that attached nothing', () => {
  it('declines names that are not there, and not a read that attached a document', () => {
    const run = runOver(['SPA.docx']);
    const refused = (name: string) => {
      const scope = new CallScope();
      inCallScope(scope, () => run.read([name], 5));
      return scope.declined;
    };
    expect(refused('Lease.pdf')).toBe(true);
    expect(refused('SPA.docx')).toBe(false);
  });
});

it('requires a handle to read one of two attachments with the same displayed path', () => {
  const path = 'Attachments/Side letter.pdf';
  const run = runOver([path, path, 'Room/Legal/Side letter.pdf']);
  expect(readInCall(run, [path], 5)).toMatch(fenced(path));
  expect(run.whole).toEqual([]);
  readInCall(run, ['d1'], 5);
  expect(run.whole.map((s) => s.rec.docId)).toEqual(['d1']);
});

it('does not unwrap an ambiguous path to a different attachment', () => {
  const literal = 'Attachments/Side letter.pdf]';
  const unwrapped = 'Attachments/Side letter.pdf';
  const run = runOver([literal, literal, unwrapped]);
  expect(readInCall(run, [literal], 5)).toContain('No document was attached');
  expect(run.whole).toEqual([]);
});

it('requires a handle to read one of two data room documents that share a path', () => {
  const path = 'Room/Legal/SPA.docx';
  const run = runOver([path, path]);
  expect(readInCall(run, [path], 5)).toMatch(fenced(path));
  expect(run.whole).toEqual([]);
});

it('binds every unique path and no shared path across 2,000 documents', () => {
  const unique = Array.from({ length: 1900 }, (_, i) => `Room/Folder ${i % 40}/Doc ${i}.pdf`);
  const shared = Array.from({ length: 100 }, (_, i) => `Room/Shared/Copy ${i}.pdf`);
  const run = runOver([...unique, ...shared, ...shared]);
  const sample = [unique[0], unique[777], unique[1899]];
  readInCall(run, sample, 5);
  expect(run.whole.map((s) => s.rec.name)).toEqual(sample);
  const ambiguous = shared.slice(0, 5);
  expect(readInCall(run, ambiguous, 5)).toMatch(fenced(ambiguous.join('; ')));
});

it('keeps 2,000 quiet documents out of a restored listing without losing access', () => {
  const records = Array.from({ length: 2_000 }, (_, index) => doc(index, `Folder/Document ${index}.pdf`));
  const where = (record: DocRecord) => record.name;
  const kit = { records: () => records, where, talk: () => {} } as unknown as AgentKit;
  const opened = records.map(({ docId }) => ({ dealId: 'deal', docId, listed: false }));
  const thread = { id: 'context', model: 'standard', tokens: 0, opened };
  const question = { deals: ['deal'], model: 'standard', thread } as never;
  const run = new AgentRun(kit, question, { steps: [] } as never, {
    width: 8, searchPage: 25, chars: 1000, limit: 2000,
  });
  expect(run.shown()).toEqual([]);
  expect(new KeptConversation(run, () => 1000).thread()?.opened).toEqual(opened);
  expect(readInCall(run, [records[0].name], 8)).toBe(`You asked to read ${records[0].docId}.`);
  run.confirmRead(run.whole);
  expect(run.shown().map(({ rec }) => rec.docId)).toEqual([records[0].docId]);
});

it('does not retain a family handle removed during dispatch', () => {
  const name = 'Draft.pdf';
  const run = runOver([name, name]);
  const sources = ['d0', 'd1'].map((docId) => ({ dealId: 'deal', rec: { docId, name } as DocRecord }));
  run.noteListing(sources.map((source) => run.retryPath(source)).join('\n'));
  const preparation: Preparation = {
    sources, listing: '', parts: [], missing: new Map([['deal/d1', 'Draft two.pdf is missing.']]),
  };
  run.noteUnavailable(preparation, [], []);
  expect(run.keptListedHandles()).toEqual(['d0']);
});

it('keeps literal wrappers and rejects ambiguous full labels among hundreds of documents', () => {
  const paths = displayedPathFixtures('Zürich');
  const selected = paths.at(-1)!;
  const bracketed = `[${selected}]`;
  const quoted = `"${selected}"`;
  const run = runOver([...paths, bracketed, bracketed.toUpperCase(), quoted]);
  readInCall(run, [bracketed, quoted, `'${selected.toUpperCase()}'`,
    selected.replace('Zürich', 'Zurich'), selected.replace('  ', ' ')], 8);
  expect(run.whole.map(({ rec }) => rec.name)).toEqual([quoted, selected]);
});

it('translates placed citations but leaves bracketed prose and invalid references as written', () => {
  const sources = [1, 2, 3].map((page) => ({ docId: 'document', doc: 'Agreement.pdf', loc: `p. ${page}` }));
  const text = 'Literal [2], [2019], $[250], and [^2]: definition. Source [^2]. Invalid [^4].';
  expect(withPlaces(text, ['document', 'document', 'document'], sources))
    .toBe('Literal [2], [2019], $[250], and [^2]: definition. Source [document p. 2]. Invalid [^4].');
});
