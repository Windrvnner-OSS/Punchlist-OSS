// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { nodeAi } from '../../src/backend/ai';
import { CitationModel as StandInService } from './citationModel';
import { memRepo } from '../adapters/memRepo';
import { keepLines, pc, val } from './docsKit';
import { roomAtScale } from './presenceRoom';

it('names explicit files chat did not read even when its model omits that fact', async () => {
  const names = ['Agreement.pdf', 'Amendment.pdf', 'Unreadable.pdf', 'Deferred.pdf'];
  const { root, records } = roomAtScale(names);
  const [local, remote, unreadable, deferred] = records;
  keepLines(root, [
    local, { ...remote, pc: 'remote' },
    { ...unreadable, pages: undefined, words: undefined, readError: 'Conversion failed' },
    deferred, ...records.slice(names.length),
  ]);
  const svc = new StandInService(() => '{"text":"I reviewed the agreement.","sources":[]}');
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), turns: 1, width: 1 });
  try {
    const attachments = [...records.slice(0, names.length).map(({ docId, name }) => ({ docId, doc: name })),
      { docId: 'unknown', doc: 'Missing.pdf' }];
    const reply = val(await ai.answer({
      dealId: 'd1', message: 'Review these files', history: [], model: 'standard', attachments,
    }));
    expect(reply.text).toContain('I reviewed the agreement.');
    for (const name of [...names.slice(1), 'Missing.pdf']) expect(reply.text).toContain(name);
    expect(reply.read?.docs).toBe(1);
  } finally {
    await ai.close();
  }
}, processTimeout);

it('names the attachment when every explicit file is unreadable', async () => {
  const { root, records } = roomAtScale(['Unreadable.pdf']);
  const [unreadable] = records;
  keepLines(root, [{ ...unreadable, pages: undefined, words: undefined, readError: 'Conversion failed' },
    ...records.slice(1)]);
  const svc = new StandInService(() => '{"text":"unused","sources":[]}');
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'office', svc);
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), turns: 1, width: 1 });
  try {
    const reply = await ai.answer({
      dealId: 'd1', message: 'Review this file', history: [], model: 'standard',
      attachments: [{ docId: unreadable.docId, doc: unreadable.name }],
    });
    expect(reply.ok).toBe(false);
    expect(JSON.stringify(reply)).toContain('Unreadable.pdf');
    expect(JSON.stringify(reply)).toContain('Conversion failed');
  } finally {
    await ai.close();
  }
}, processTimeout);

it('reports a single count for 2,000 candidates not sighted by this PC', async () => {
  const { root } = roomAtScale();
  let turn = 0;
  const svc = new StandInService(({ system }) => {
    if (!system?.includes('You work in turns')) return '{}';
    return ++turn === 1 ? '{"tool":"search","what":"documents","query":"contract"}'
      : '{"text":"No available contracts.","sources":[]}';
  });
  (svc as { converse?: unknown }).converse = undefined;
  const { docs, keeper } = pc(root, 'home', svc);
  const ai = nodeAi({ docs, keeper, service: svc, repo: memRepo(), turns: 2 });
  try {
    const reply = val(await ai.answer({ dealId: 'd1', message: 'Find contracts', history: [], model: 'standard' }));
    const notes = reply.research?.steps.map(({ result }) => result).join(' ');
    expect(notes).toContain('2,000 candidates not sighted on this PC');
    expect(notes).not.toContain('File 0.pdf');
  } finally {
    await ai.close();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
