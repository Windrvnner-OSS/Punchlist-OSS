// @vitest-environment node
import { expect, it, onTestFinished } from 'vitest';
import { cutOff } from '../../src/backend/limits';
import { deal, setup, sizing, val } from './aiKit';

it('changes workstream grouping without dropping matches', async (context) => {
  context.onTestFinished(() => {
    sizing.workstreamReplyTokens = 16;
  });
  const items = [
    'Review the lease',
    'Read the facility agreement',
    'Check the site permits',
    'Review the collateral',
    'Read the capacity agreement',
  ].map((text) => ({ text }));
  const groups = [
    { estimate: 16, sizes: [4, 1] },
    { estimate: 32, sizes: [2, 2, 1] },
  ];
  for (const { estimate, sizes } of groups) {
    sizing.workstreamReplyTokens = estimate;
    const seen: string[][] = [];
    const service = setup(({ prompt }) => {
      const lines = [...prompt.matchAll(/^\[(W\d+)\] (.+)$/gm)];
      seen.push(lines.map((line) => line[2]));
      return { items: lines.map((line) => ({ n: line[1], workstream: 'Legal' })) };
    });
    service.svc.outputLimit = () => 107; // The existing 60% share gives 64 usable tokens.
    const result = val(await service.ai.matchWorkstreams!({ items, workstreams: ['Legal'] }));
    expect(seen.map((part) => part.length)).toEqual(sizes);
    expect(seen.flat()).toEqual(items.map(({ text }) => text));
    expect(result.matches).toEqual(items.map((_, at) => ({ at, workstream: 'Legal' })));
  }
});

it('resolves remaining workstream items after a cut-off reply with configured sizing', async (context) => {
  sizing.workstreamReplyTokens = 32;
  context.onTestFinished(() => {
    sizing.workstreamReplyTokens = 16;
  });
  const service = setup(({ prompt }) => ({
    items: [...prompt.matchAll(/^\[(W\d+)\] /gm)].map((line) => ({ n: line[1], workstream: 'Legal' })),
  }));
  service.svc.outputLimit = () => 107;
  const complete = service.svc.complete.bind(service.svc);
  const requested: string[][] = [];
  service.svc.complete = async (input) => {
    requested.push([...input.prompt.matchAll(/^\[W\d+\] (.+)$/gm)].map((line) => line[1]));
    if (requested.length === 1) throw cutOff('test reply was cut off', '{"items": [');
    return complete(input);
  };
  const items = ['Review the lease', 'Read the facility agreement'].map((text) => ({ text }));
  const result = val(await service.ai.matchWorkstreams!({ items, workstreams: ['Legal'] }));
  expect(requested).toEqual([[items[0].text, items[1].text], [items[0].text], [items[1].text]]);
  expect(result.matches).toEqual(items.map((_, at) => ({ at, workstream: 'Legal' })));
});

it.each([
  { max: 51, kept: 50 },
  { max: 100, kept: 49 },
])('regenerates older deal briefs after trimming from $max to $kept', async ({ max, kept }) => {
  sizing.briefCacheMax = max;
  sizing.briefCacheKept = kept;
  onTestFinished(() => {
    sizing.briefCacheMax = 100;
    sizing.briefCacheKept = 50;
  });
  const service = setup(() => ({ paragraphs: ['Review the collateral.'] }));
  for (let index = 1; index <= max + 1; index++) {
    const id = String(index);
    const title = `Collateral review ${index}`;
    await deal(service.repo, id, title);
    const findingId = `f_${id}`;
    val(await service.repo.transaction({
      writes: [{
        kind: 'finding', id: findingId, expectedRev: null,
        data: { id: findingId, dealId: id, title, workstream: 'Legal', status: 'open', body: ['Collateral'] },
      }],
      index: { dealId: id, add: [{ kind: 'finding', id: findingId }] },
    }));
  }
  const read = async (index: number) => {
    expect(val(await service.ai.dealBrief!(String(index))).paragraphs).toEqual(['Review the collateral.']);
  };
  for (let index = 1; index <= max; index++) await read(index);
  await read(1);
  expect(service.calls).toHaveLength(max);
  await read(max + 1);
  const lastEvicted = max + 1 - kept;
  await read(lastEvicted + 1);
  expect(service.calls).toHaveLength(max + 1);
  await read(lastEvicted);
  expect(service.calls).toHaveLength(max + 2);
  expect(service.calls.at(-1)?.prompt).toContain(`Collateral review ${lastEvicted}`);
});
