import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { ordinaryDocumentReply } from './documentReplies';
import { withEvidenceDocs } from './evidenceDocsKit';
import { ask, BARE, deal, isFirstTurn, isTurn, searchFor, searching, val, type Call, quoted } from './aiKit';
import { recordMatches, LISTED_ID, itemsIn, isAgentAsk } from './reviewKit';
import { describe, it, expect, vi } from 'vitest';
import { nodeAi } from '../../src/backend/ai';
import { processTimeout } from '../deadlines';
import type { UsageRun as UsageEntry } from '../../src/ports/usage';
import { CitationModel as StandInService } from './citationModel';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { memRepo } from '../adapters/memRepo';

vi.setConfig(processDeadlines('testTimeout'));

describe('what a document is', () => {
  it('every call is counted by what it was for and which model took it, and each run reports its own', async () => {
    // the search helper's first answer cannot be read: it is sent back once
    const fix = () => ({ text: [[{ sentence: 'No relevant passage.', absent: true }]], sources: [] });
    const reply = (_c: Call, n: number) => (n === 1 ? 'not json at all' : fix());
    const query = (c: Call) => (c.prompt.includes('And the margin?') ? 'margin' : 'lock-up ratio');
    const s = searching(reply, query, BARE(), { describes: true, fix });
    val(await s.ai.answer(ask('What is the lock-up ratio?')));
    await s.ai.described('d1');
    const line = (e: UsageEntry) => e.calls.map((l) => `${l.kind}/${l.model} ×${l.calls} docs ${l.docs}`).sort();
    const run = (name: string, nth = 0) => s.usage.filter((e) => e.run === name)[nth];
    expect(s.usage.map((e) => [e.run, e.dealId]).sort()).toEqual([
      ['answer', 'd1'],
      ['describe', 'd1'],
    ]);
    expect(run('answer').at).toMatch(/^2026-11-10T/);
    // the search helper reads the documents on the fast model; both main-session turns have no attached documents
    expect(line(run('answer'))).toEqual([
      'answer/thorough ×2 docs 0',
      'fix/fast ×1 docs 0',
      'search/fast ×1 docs 2',
    ]);
    expect(line(run('describe'))).toEqual(['describe/fast ×2 docs 2']);
    const search = run('answer').calls.find((l) => l.kind === 'search')!;
    expect(search.sent).toBe(s.calls[0].prompt.length);
    expect(search.received).toBe('not json at all'.length);
    const turn = run('answer').calls.find((l) => l.kind === 'answer')!;
    expect(turn.sent).toBe(s.turns.reduce((sum, c) => sum + c.prompt.length, 0));
    // the same run, again
    val(await s.ai.answer(ask('And the margin?')));
    await s.ai.described('d1');
    expect(line(run('answer', 1))).toEqual(['answer/thorough ×2 docs 0', 'search/fast ×1 docs 1']);
    // and the whole, since the app started
    expect(
      s.ai
        .usage()
        .map((l) => `${l.kind}/${l.model} ×${l.calls}`)
        .sort(),
    ).toEqual(['answer/thorough ×4', 'describe/fast ×3', 'fix/fast ×1', 'search/fast ×2']);
    val(await s.ai.gaps('d1'));
    expect(s.usage.length).toBe(4); // a run that asks no model reports nothing
  });
});

/** a minimal PDF of `pages` pages, each saying `text` and its number */
const pdf = (text: string, pages: number) => {
  const kids = Array.from({ length: pages }, (_, i) => `${3 + i * 2} 0 R`).join(' ');
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`];
  for (let i = 0; i < pages; i++) {
    const stream = `BT /F1 12 Tf 72 720 Td (${text} ${i + 1}) Tj ET`;
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  let out = '%PDF-1.4\n';
  const at: number[] = [];
  objs.forEach((o, i) => {
    at.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('');
  const trailer = `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`;
  return new TextEncoder().encode(`${out}xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${xref}${trailer}`);
};

/** the standard model's answer for one checklist item of the real-folder test: the lock-up item is a finding */
const settled = (it: { tag: string; text: string }, d: (name: string) => string | undefined) =>
  /lock-up/.test(it.text)
    ? {
        id: it.tag,
        result: 'finding',
        title: 'Lock-up differs',
        workstream: 'Legal',
        body: ['One says 1.25x. [^1] The other 1.30x. [^2]'],
        next: 'Ask counsel.',
        sources: [
          quoted({ doc: d('Credit Agreement.pdf'), page: 14 }),
          quoted({ doc: d('Term sheet.pdf'), page: 3 }),
        ],
      }
    : { id: it.tag, result: 'more', need: 'model audit report' };

describe('documents and runners together, on a real folder', () => {
  it(
    'index, first pass, ask: every citation opens, and the menu stays out of checks and chat',
    async () => {
      const fs = await import('node:fs');
      const os = await import('node:os');
      const path = await import('node:path');
      const { nodeDocuments } = await import('../../src/backend/documents');
      const { nodeFolder } = await import('../../src/backend/nodeFolder');
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dil-ai-'));
      const vdr = path.join(root, 'vdr');
      fs.mkdirSync(path.join(vdr, '01 Finance'), { recursive: true });
      fs.mkdirSync(path.join(vdr, '09 Misc'));
      fs.writeFileSync(path.join(vdr, '01 Finance', 'Credit Agreement.pdf'), pdf('facility', 20));
      fs.writeFileSync(path.join(vdr, '01 Finance', 'Term sheet.pdf'), pdf('term sheet', 5));
      fs.writeFileSync(path.join(vdr, '09 Misc', 'Lunch menu.pdf'), pdf('menu', 1));
      let asked: string[] = [];
      const svc = new StandInService((c) => {
        const call = c as Call;
        const d = (name: string) => new RegExp(`^(${LISTED_ID}): (?:.*/)?${name}`, 'm').exec(call.prompt)?.[1];
        const menu = call.prompt.startsWith('Describe the document Lunch menu.pdf.');
        const reading = ordinaryDocumentReply(call.prompt, menu ? ['menu'] : ['lock-up']);
        if (reading) return JSON.stringify(reading);
        if (isAgentAsk(call)) {
          // the agent reads the agreement and the term sheet, and cites both for each item
          if (/This is turn 1 of/.test(call.prompt)) {
            // a later turn does not list them again
            asked = ['b1', 's1'].filter((id) => recordMatches(call.prompt).some((m) => m[1] === id));
            return JSON.stringify({
              tool: 'read',
              docs: ['vdr/01 Finance/Credit Agreement.pdf', 'vdr/01 Finance/Term sheet.pdf'],
            });
          }
          const quote = 'As the item requires.';
          const where = [
            { doc: d('Credit Agreement.pdf'), page: 14, quote },
            { doc: d('Term sheet.pdf'), page: 3, quote },
          ];
          // only the items it was asked about: a gap the standard model sends back to it is searched for alone
          // the lock-up item is flagged for the standard model to settle; the other passes, and is sampled (all are)
          return JSON.stringify({
            items: asked.map((id) => ({ id, result: id === 'b1' ? 'finding' : 'ok', where })),
          });
        }
        if (itemsIn(call).length) return JSON.stringify({ items: itemsIn(call).map((it) => settled(it, d)) });
        if (isTurn(call) && isFirstTurn(call)) return JSON.stringify(searchFor('lock-up'));
        return JSON.stringify({
          text: [[{ sentence: 'It is 1.25x in the agreement.', cites: [1] }]],
          sources: [quoted({ doc: d('Credit Agreement.pdf'), page: 14 })],
        });
      });
      const shared = nodeFolder(path.join(root, 'shared'));
      const local = nodeFolder(path.join(root, 'local'));
      const keeper = new StoreKeeper(svc, local, { recheckMs: 0 });
      const repo = memRepo();
      await deal(repo);
      const passes: Promise<unknown>[] = [];
      let ai: ReturnType<typeof nodeAi>;
      const docs = nodeDocuments({
        shared,
        local,
        sharedPath: path.join(root, 'shared'),
        installId: 'office',
        keeper,
        folders: async () => [vdr],
        onIndexed: (d) => {
          ai.describeSoon(d, docs.records(d).map(({ docId }) => docId));
          passes.push(ai.described(d).then(() => ai.firstPass(d)));
        },
      });
      ai = nodeAi({
        service: svc,
        docs,
        keeper,
        repo,
        shared,
        installId: 'office',
        checklist: () => ({
          broad: [{ id: 'b1', text: 'The lock-up ratio is the same in the credit agreement and the term sheet' }],
          product: [],
          sector: [{ id: 's1', text: 'The model has been audited' }],
        }),
      });
      val(await docs.index('d1', [{ path: vdr, label: 'VDR', files: 0, size: '', indexed: 0, reviewed: 0 }]));
      await docs.settled('d1');
      await Promise.all(passes);
      // Indexing counts the words and page numbers before the model describes each PDF (#1147).
      const pageNumbers = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1)).sort();
      expect(docs.records('d1').map((r) => [r.rel, r.pages, r.words, r.summary])).toEqual([
        ['01 Finance/Credit Agreement.pdf', 20, ['facility', ...pageNumbers(20)], 'This is Credit Agreement.pdf.'],
        ['01 Finance/Term sheet.pdf', 5, ['sheet', 'term', ...pageNumbers(5)], 'This is Term sheet.pdf.'],
        ['09 Misc/Lunch menu.pdf', 1, ['1', 'menu'], 'This is Lunch menu.pdf.'],
      ]);
      expect(svc.uploads).toBe(3);
      const found = val(await repo.list('finding', 'd1')).map(
        (l) => l.envelope.data as { title: string; sources: { doc: string; docId: string; loc: string }[] },
      );
      expect(found.map((f) => f.title)).toEqual(['Lock-up differs']);
      const a = val(
        await ai.answer({ dealId: 'd1', message: 'What is the lock-up?', history: [], model: 'standard' }),
      );
      expect(a.sources.length).toBe(1);
      const menu = [...svc.files].find(([, file]) => file.name.endsWith('__Lunch menu.pdf'))![0];
      const menuReads = svc.calls.filter(({ files }) => files?.includes(menu));
      expect(menuReads.map(({ prompt }) => prompt.split('\n')[0])).toEqual(['Describe the document Lunch menu.pdf.']);
      for (const src of [...found[0].sources, ...a.sources])
        expect(val(await docs.page('d1', { doc: src.doc, docId: src.docId }, src.loc))).toMatchObject({
          kind: 'pdf',
          page: Number(src.loc.slice(3)),
        });
      expect(val(await ai.gaps('d1'))).toEqual([{ id: 's1', title: 'The model has been audited' }]);
      expect(fs.readdirSync(path.join(root, 'shared')).filter((n) => n.startsWith('checks-'))).toEqual([
        'checks-office-d1.jsonl',
      ]); // beside the deal's other shared files, and a second window on the same folder reads it
      expect(
        val(
          await nodeAi({
            service: svc,
            docs: withEvidenceDocs({ attachedRoom: () => 'Attachments', records: docs.records, wanted: docs.wanted }),
            keeper,
            repo,
            shared,
            installId: 'home',
          }).gaps('d1'),
        ),
      ).toEqual([{ id: 's1', title: 'The model has been audited' }]);
      await ai.described('d1');
      expect(svc.calls.filter((c) => c.prompt.startsWith('Describe'))).toHaveLength(3);
      fs.rmSync(root, { recursive: true, force: true });
    },
    processTimeout,
  );
});
