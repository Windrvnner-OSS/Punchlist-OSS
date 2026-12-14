// @vitest-environment node
import { revisions } from './comparisonFixture';
import { describe, expect, it, vi } from 'vitest';
import { checkAgent } from '../../src/backend/agentCheckLoop';
import { treeKit } from '../../src/backend/agentTreeKit';
import { ATTACHED, roomPath, shownPath } from '../../src/backend/roomPath';
import type { DocRecord } from '../../src/backend/documents';
import { NOT_GIVEN } from './reviewKit';
import { documentDescription } from './documentReplies';
import { ITEM, rec, kitWith, question, agent, folder, find, answerOf, resultOf } from './agentCheckToolsKit';

describe('a check run', () => {
  it.each([folder('Attachments'), find('SPA v1')])('lists readable attachment draft handles in $tool', async (tool) => {
    const records = [
      { ...rec(10, 'd2/office/old.pdf'), folder: ATTACHED, name: 'SPA v1.pdf' },
      { ...rec(11, 'd2/office/new.pdf'), folder: ATTACHED, name: 'SPA v2.pdf' },
      { ...rec(12, 'd2/laptop/other.pdf'), folder: ATTACHED, name: 'SPA v2.pdf' },
    ];
    Object.assign(records[0], documentDescription('First revision'));
    Object.assign(records[1], documentDescription('Second revision'));
    const where = (record: DocRecord) => shownPath(record, 'Attachments');
    const { kit, seen } = kitWith((turn, seen) => {
      if (turn === 1) return tool;
      if (turn === 2) {
        const entry = /^BEGIN DOCUMENT TEXT (d2\/doc_[0-9a-f]{24})\nAttachments\/SPA v2\.pdf$/m;
        const handle = entry.exec(resultOf(seen, 2))?.[1];
        return { tool: 'read', docs: handle ? [handle] : [] };
      }
      return answerOf({ id: ITEM, result: 'gap' });
    }, {
      where,
      tree: () => treeKit({
        decisions: [revisions(records[0].docId, records[1].docId)],
        dealId: 'd2', records, shut: new Map(), clean: new Map(), where,
        rank: (_not, query) => records.filter((record) => record.name.includes(query)),
      }),
    });
    const done = await agent(kit).check(question({ withDeal: true, deals: ['d2', 'd1'] }));
    const shown = resultOf(seen, 2);
    expect(shown).toContain(`BEGIN DOCUMENT TEXT d2/${records[0].docId}\nAttachments/SPA v1.pdf`);
    expect(shown).toContain(`BEGIN DOCUMENT TEXT d2/${records[1].docId}\nAttachments/SPA v2.pdf`);
    expect(shown.split('Draft family:')[1]).not.toContain(`d2/${records[2].docId}`);
    expect(shown).not.toContain('newest is');
    expect(shown).not.toContain('d1/doc_');
    expect(shown).not.toMatch(/@attachments|d2\/office|d2\/laptop/);
    expect(done.docs).toEqual([records[1].docId]);
  });

  it.each([
    { tool: 'open_folder', withDeal: false },
    { tool: 'open_folder', withDeal: true },
    { tool: 'find', withDeal: false },
    { tool: 'find', withDeal: true },
  ])('$tool lists readable handles for duplicate attachment paths (with deal: $withDeal)',
    async ({ tool, withDeal }) => {
      const attachments = ['office', 'laptop'].map((install, index) => ({
        ...rec(10 + index, `d1/${install}/file.pdf`), folder: ATTACHED, name: 'SPA.pdf',
      }));
      const where = (record: DocRecord) => shownPath(record, 'Attachments');
      const listingTool = tool === 'find' ? find('SPA') : folder('Attachments');
      const { kit, seen } = kitWith((turn, seen) => {
        if (turn === 1) return listingTool;
        if (turn === 2) {
          const handles = [...resultOf(seen, 2).matchAll(/^BEGIN DOCUMENT TEXT (\S+)\n  Attachments\/SPA\.pdf$/gm)];
          const handle = handles[1]?.[1];
          return { tool: 'read', docs: handle ? [handle] : [] };
        }
        return answerOf({ id: ITEM, result: 'gap' });
      }, {
        where,
        tree: () => treeKit({
          dealId: 'd1', records: attachments, shut: new Map(), clean: new Map(), where, rank: () => attachments,
        }),
      });
      const done = await agent(kit).check(question({ withDeal, deals: withDeal ? ['d1', 'd2'] : ['d1'] }));
      for (const attachment of attachments) {
        const handle = withDeal ? `d1/${attachment.docId}` : attachment.docId;
        const entry = `BEGIN DOCUMENT TEXT ${handle}\n  Attachments/SPA.pdf\nEND DOCUMENT TEXT ${handle}`;
        expect(resultOf(seen, 2)).toContain(entry);
      }
      expect(done.docs).toEqual([attachments[1].docId]);
    });

  it.each([folder('Room/Legal'), find('SPA')])('reads a shared room path via the handle from $tool', async (tool) => {
    const records = [
      { ...rec(10, 'Legal/SPA.pdf'), folder: 'D:/Deal/Room' },
      { ...rec(11, 'Legal/spa.pdf'), folder: 'E:/Archive/Room' },
    ];
    const { kit, seen } = kitWith((turn, seen) => {
      if (turn === 1) return tool;
      if (turn === 2) {
        const handle = /^BEGIN DOCUMENT TEXT (\S+)\n  Room\/Legal\/spa\.pdf$/m.exec(resultOf(seen, 2))?.[1];
        return { tool: 'read', docs: handle ? [handle] : [] };
      }
      return answerOf({ id: ITEM, result: 'gap' });
    }, {
      where: roomPath,
      tree: () => treeKit({
        dealId: 'd1', records, shut: new Map(), clean: new Map(), where: roomPath, rank: () => records,
      }),
    });
    const done = await agent(kit).check(question());
    for (const [index, name] of ['SPA', 'spa'].entries()) {
      const handle = records[index].docId;
      const entry = `BEGIN DOCUMENT TEXT ${handle}\n  Room/Legal/${name}.pdf\nEND DOCUMENT TEXT ${handle}`;
      expect(resultOf(seen, 2)).toContain(entry);
    }
    expect(resultOf(seen, 2)).not.toContain('(id:');
    expect(done.docs).toEqual([records[1].docId]);
  });

  it('looks up shared handles once for 2,000 documents, leaving unique paths without handles', async () => {
    const records = Array.from({ length: 2_000 }, (_, index) => {
      const name = index < 200 ? `Shared ${index % 100}.pdf` : `Unique ${index}.pdf`;
      return { ...rec(index, `d1/install-${index}/file.pdf`), name, folder: ATTACHED };
    });
    const display = (record: DocRecord) => shownPath(record, 'Attachments');
    const where = vi.fn(display);
    const tools = [folder('Attachments'), find('Unique 201'), answerOf({ id: ITEM, result: 'gap' })];
    const { kit, seen } = kitWith((turn) => tools[turn - 1], {
      where,
      tree: () => treeKit({
        dealId: 'd1', records, shut: new Map(), clean: new Map(), where: display,
        rank: (_not, query) => records.filter((record) => record.name.includes(query)),
      }),
    });
    await checkAgent(kit, { turns: 6, width: 2, searchPage: 2_000 }).check(question());
    const listing = resultOf(seen, 2);
    const entries = [...listing.matchAll(/^BEGIN DOCUMENT TEXT (doc_\S+)\n  Attachments\/(Shared \d+)\.pdf$/gm)];
    expect(entries).toHaveLength(200);
    expect(listing).not.toContain('(id:');
    expect(listing).toMatch(/^  Attachments\/Unique 1999\.pdf$/m);
    expect(resultOf(seen, 3)).toMatch(/^  Attachments\/Unique 201\.pdf$/m);
    expect(resultOf(seen, 3).split('You searched for')[1]).not.toContain('BEGIN DOCUMENT TEXT doc_');
    expect(where).toHaveBeenCalledTimes(records.length);
  });

  it.each(['Attachments', 'Attachments (in the app)'])('names %s in the activity step', async (label) => {
    const path = `${label}/Side letter.pdf`;
    const attachment = rec(5, path);
    const { kit, seen } = kitWith((n) => n === 1 ? folder(label) : answerOf({ id: ITEM, result: 'gap' }), {
      tree: () => treeKit({
        dealId: 'd1', records: [attachment], shut: new Map(), clean: new Map(),
        where: () => path, rank: () => [],
      }),
    });
    const check = await agent(kit).check(question());
    expect(resultOf(seen, 2)).toContain(path);
    expect(check.research.steps).toContainEqual(expect.objectContaining({
      text: `Opened “${label}”`, result: '1 document directly in it', done: true,
    }));
  });

  it('retries an unread document by handle when its path is shared', async () => {
    const records = ['office', 'laptop'].map((install, index) => ({
      ...rec(10 + index, `d1/${install}/file.pdf`), folder: ATTACHED, name: 'SPA.pdf',
    }));
    const away = records[1].docId;
    const where = (record: DocRecord) => shownPath(record, 'Attachments');
    let validation: Promise<(string | boolean)[]> | undefined;
    const { kit, seen } = kitWith((turn, seen) => {
      if (turn === 1) return { tool: 'read', docs: [away] };
      if (turn === 2) {
        const handle = /Attachments\/SPA\.pdf \(id: ([^)]+)\)/.exec(resultOf(seen, 2))?.[1];
        const check = seen.asks[1].unusable!;
        const mention = answerOf({ id: ITEM, result: 'gap', need: `The listed draft ${away} could not be opened.` });
        const cited = answerOf({ id: ITEM, result: 'ok', where: [{ doc: away, page: 1 }] });
        validation = Promise.all([
          check(JSON.stringify([{ name: 'read', args: { docs: [away] } }]), { tool: 'read', docs: [away] }),
          check(JSON.stringify({ tool_calls: [{ tool: 'read', docs: [away] }, { tool: 'find', query: 'SPA' }] })),
          check(JSON.stringify({ tool: 'read', docs: [records[0].docId] })),
          check(JSON.stringify(mention)),
          check(JSON.stringify(cited)),
        ]);
        return { tool: 'read', docs: [handle ?? 'Attachments/SPA.pdf'] };
      }
      return answerOf({ id: ITEM, result: 'gap' });
    }, {
      where,
      tree: () => treeKit({
        dealId: 'd1', records, shut: new Map(), clean: new Map(), where, rank: () => records,
      }),
      send: async (sent) => ({
        files: [], listing: '', got: seen.prompts.length === 1 ? [] : sent,
      }),
    });
    const done = await agent(kit).check(question());
    expect(resultOf(seen, 2)).toContain(`Attachments/SPA.pdf (id: ${away})`);
    const refused = expect.stringMatching(NOT_GIVEN);
    expect(await validation).toEqual([false, false, refused, false, refused]);
    expect(done.docs).toEqual([away]);
  });
});
