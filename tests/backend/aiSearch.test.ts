// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { countWords } from '../../src/backend/wordIndex';
import { testWordIndex } from './wordIndexKit';
import {
  ask, deal, describing, doc, isFirstTurn, readOrder, searchFor, searching, searchRoomFiller, sentNames, setup, val,
} from './aiKit';

describe('answers', () => {
  afterEach(() => {
    describing.builtInSynonyms = true;
  });

  it.each([false, true])('searches a large room with built-in synonyms set to %s', async (enabled) => {
    describing.builtInSynonyms = enabled;
    const query = 'power purchase agreement';
    const recs = { d1: [
      doc(20, 'Power Purchase Agreement.pdf'),
      doc(21, 'PPA.pdf'),
      ...searchRoomFiller(600),
    ] };
    const fixture = searching(() => ({ text: 'Done.', sources: [] }), query, recs);
    val(await fixture.ai.answer(ask(query)));
    const read = readOrder(fixture.calls[0]);
    expect(read).toContain('vdr/Power Purchase Agreement.pdf');
    expect(read.includes('vdr/PPA.pdf')).toBe(enabled);
  });

  it.each(['ELT', 'equipment lease transfer'])('finds literal matches for %s with expansion off', async (query) => {
    describing.builtInSynonyms = false;
    const recs = { d1: [
      doc(20, 'ELT - Equipment Lease Transfer.pdf'),
      doc(21, 'Equipment Lease Transfer.pdf'),
      doc(22, 'Export License Terms.pdf'),
      ...searchRoomFiller(600),
    ] };
    const fixture = searching(() => ({ text: 'Done.', sources: [] }), query, recs);
    val(await fixture.ai.answer(ask(query)));
    const read = readOrder(fixture.calls[0]);
    expect(read).toContain('vdr/ELT - Equipment Lease Transfer.pdf');
    expect(read.includes('vdr/Equipment Lease Transfer.pdf')).toBe(query !== 'ELT');
    expect(read).not.toContain('vdr/Export License Terms.pdf');
  });

  it.each(['chat', 'folder'])('%s searches break equal document scores by path', async (route) => {
    const earlier = doc(20, 'A permit.pdf', { rel: 'Permits/A permit.pdf' });
    const later = doc(21, 'Z permit.pdf', { rel: 'Permits/Z permit.pdf' });
    const stronger = doc(22, 'B permit expiry.pdf', { rel: 'Permits/B permit expiry.pdf' });
    const filler = searchRoomFiller(597);
    const query = 'permit expiry';
    const reply = { text: 'Done.', sources: [] };
    const fixture = setup(() => reply, { d1: [later, earlier, stronger, ...filler] }, {
      turn: (c) => {
        if (!isFirstTurn(c)) return reply;
        return route === 'chat' ? searchFor(query) : { tool: 'folder', folder: 'Permits', lookFor: query };
      },
    });
    val(await fixture.ai.answer(ask(query)));
    expect(readOrder(fixture.calls[0])).toEqual([
      'vdr/Permits/B permit expiry.pdf',
      'vdr/Permits/A permit.pdf',
      'vdr/Permits/Z permit.pdf',
    ]);
  });

  it.each([
    ['file', 'ELT - Export License Terms.pdf', 'ELT - Export License Terms.pdf'],
    ['folder', 'Terms.pdf', 'ELT - Export License Terms/Terms.pdf'],
  ])('finds literal initials in a %s name without using it to expand the query', async (_, name, rel) => {
    const query = 'ELT';
    const recs = { d1: [doc(20, name, { rel }), doc(21, 'Export License Terms.pdf'), ...searchRoomFiller(598)] };
    const fixture = searching(() => ({ text: 'Done.', sources: [] }), query, recs);
    val(await fixture.ai.answer(ask(query)));
    const read = readOrder(fixture.calls[0]);
    expect(read).toContain(`vdr/${rel}`);
    expect(read).not.toContain('vdr/Export License Terms.pdf');
  });

  it.each(['ELT', 'equipment lease transfer'])('finds description keywords for %s in the word index', async (query) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'description-search-'));
    try {
      describing.builtInSynonyms = false;
      const described = doc(20, 'Terms.pdf', { keywords: ['ELT', 'equipment lease transfer'] });
      const byName = doc(21, 'ELT - Equipment Lease Transfer.pdf');
      const index = testWordIndex(nodeFolder(root));
      const unrelated = countWords('General conditions.');
      index.add('d1', described.docId, unrelated);
      index.add('d1', byName.docId, unrelated);
      const recs = { d1: [described, byName, ...searchRoomFiller(598)] };
      const fixture = searching(() => ({ text: 'Done.', sources: [] }), query, recs, { wordIndex: index });
      val(await fixture.ai.answer(ask(query)));
      expect(readOrder(fixture.calls[0])).toEqual(['vdr/ELT - Equipment Lease Transfer.pdf', 'vdr/Terms.pdf']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads the document the person names', async () => {
    const fixture = searching(() => ({ text: 'ok', sources: [] }), 'side letter step-in');
    val(await fixture.ai.answer(ask('What does the side letter say about step-in?')));
    expect(sentNames(fixture.calls[0])).toContain('Side letter.pdf');
    expect(sentNames(fixture.calls[0])).not.toContain('Board minutes March.pdf');
  });

  it('interleaves the top keyword hits across deals', async () => {
    const fixture = searching(() => ({ text: 'ok', sources: [] }), 'lock-up', undefined, { width: 2 });
    await deal(fixture.repo, 'd1');
    await deal(fixture.repo, 'd2', 'Project Wingtip');
    val(await fixture.ai.answer({ message: 'What is the lock-up?', history: [], model: 'standard' }));
    expect(sentNames(fixture.calls[0])).toEqual(['Credit Agreement.pdf', 'Wingtip credit agreement.pdf']);
  });
});
