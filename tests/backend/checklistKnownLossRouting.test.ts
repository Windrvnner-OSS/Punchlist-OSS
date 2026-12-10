// @vitest-environment node
import { expect, it } from 'vitest';
import { agreement, license, permit, seedNamedWork, terms } from './checklistKnownLossKit';
import { checkLines, deal, itemsIn, Mem, sentNames, setup, val } from './reviewKit';
import { quotedPlace } from './ownReadsKit';

const uploadError = 'The pages could not be read.';
const notice = `Agreement.pdf: stand-in (standard): ${uploadError}`;

function knownLossWork() {
  const shared = new Mem();
  seedNamedWork(shared);
  const events: string[] = [];
  const append = shared.append.bind(shared);
  shared.append = (name, text) => {
    append(name, text);
    if (!name.startsWith('checks-')) return;
    const { item, result } = JSON.parse(text);
    if (item && result) events.push(`write ${item} ${result}`);
  };
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    events.push(`ask ${rows.map(({ tag }) => tag).join(',')} ${sentNames(call).join(',')}`);
    return { items: rows.map(({ tag }) => ({ id: tag, result: 'ok', where: [quotedPlace(license.docId)] })) };
  }, { d1: [agreement, license] }, {
    agent: (call) => {
      if (call.prompt.includes('This is turn 1 of')) {
        events.push('search terms');
        return { tool: 'find', query: 'signed agreement' };
      }
      return { items: [{ id: terms.id, result: 'gap', need: 'Signed agreement' }] };
    },
    shared, width: 3, installId: 'office', checklist: () => ({ broad: [terms, permit], product: [], sector: [] }),
  });
  const upload = check.svc.upload.bind(check.svc);
  check.svc.upload = async (input) => {
    if (input.name.endsWith(agreement.name)) {
      throw Object.assign(new Error(uploadError), { status: 415, provider: 'stand-in', model: 'standard' });
    }
    return upload(input);
  };
  return { ...check, shared, events };
}

it('reports a selected named upload loss without searching before routing is enabled', async () => {
  const check = knownLossWork();
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    expect(check.events).toEqual(['ask terms,permit Permit.pdf', 'write terms unsettled', 'write permit ok']);
    const lines = checkLines(check.shared);
    const owner = lines.find(({ item }) => item === terms.id);
    expect(owner?.why?.split(notice)).toHaveLength(2);
    const peer = lines.find(({ item }) => item === permit.id);
    expect(peer).toMatchObject({ result: 'ok', docs: [license.docId] });
    expect(peer?.why).toBeUndefined();
  } finally {
    await check.ai.close();
  }
});
