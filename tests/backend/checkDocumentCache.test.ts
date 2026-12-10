// @vitest-environment node
import type Anthropic from '@anthropic-ai/sdk';
import { expect, it } from 'vitest';
import { claudeService } from '../../src/backend/claude';
import { claudeTiers } from '../fixtures/claudeTiers';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { fakeApi } from './claudeStandIn';
import { dealList } from './dealList';
import { agentReads, clock, deal, doc, isAgentAsk, itemsIn, Mem, OK, setup, val } from './reviewKit';

const target = 'Bluefin Marine Ltd';
const parties = `- Target: ${target}`;
const agreement = doc(1, 'Credit Agreement.pdf');
const checklist = dealList().items.slice(0, 2_000).map((text, index) => ({ id: `credit-${index}`, text }));

function room(count: number) {
  const agent = agentReads({ d1: [agreement] });
  let cutNext = false;
  const api = fakeApi({
    answer: ({ said, system }) => {
      const call = { model: 'fast', prompt: said, files: [] };
      if (isAgentAsk({ system })) return { text: JSON.stringify(agent(call)) };
      if (said.includes('does it still stand as written?')) return { text: '{"stands":true}' };
      const asked = itemsIn(call);
      if (cutNext && asked.length) {
        cutNext = false;
        return { text: '{"items":[', stop: 'max_tokens' };
      }
      const { result, where } = OK(call);
      const items = asked.map(({ tag }) => ({
        id: tag, result, where: where?.map((place) => ({ ...place, about: target })),
      }));
      return { text: JSON.stringify({ items }) };
    },
  });
  const claude = claudeService({ key: 'test', models: claudeTiers, fetch: api.fetch });
  const service = { ...claude, converse: undefined, outputLimit: () => 16_000 };
  const world = setup(() => ({ items: [] }), { d1: [agreement] }, {
    service, keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0, clock }),
    checklist: () => ({ broad: checklist.slice(0, count), product: [], sector: [] }),
    samplePercent: 0,
    batch: 2_000, // Let model limits split one round batch into 53 parts (#455).
  });
  return { api, world, cutNextCheck: () => { cutNext = true; } };
}

async function check(count: number, cutFirst = false) {
  const { api, world, cutNextCheck } = room(count);
  await deal(world.repo);
  const held = val(await world.repo.get('deal', 'd1'))!;
  val(await world.repo.transaction({
    writes: [{
      kind: 'deal', id: 'd1', expectedRev: held.rev,
      data: { id: 'd1', name: 'Project Proseware', memory: [{ topic: 'parties', text: parties }] },
    }],
  }));
  val(await world.ai.firstPass('d1'));
  api.sent.length = 0;
  if (cutFirst) cutNextCheck();
  const summary = val(await world.ai.checkAll({ dealId: 'd1', deep: true }));
  expect(summary).toMatchObject({ itemsInRound: count, unchecked: { items: 0 } });
  return api.sent.flatMap(({ messages }) => {
    const [message] = messages as Anthropic.MessageParam[];
    const blocks = message.content;
    if (!Array.isArray(blocks)) return [];
    const prompt = blocks.at(-1);
    if (prompt?.type !== 'text' || !itemsIn({ model: 'fast', prompt: prompt.text, files: [] }).length) return [];
    return [blocks];
  });
}

it('sends byte-identical shared and document blocks across all 53 parts of a 2,000-item check', async () => {
  const parts = await check(2_000);
  expect(parts).toHaveLength(53);
  expect(parts[0].map(({ type }) => type)).toEqual(['text', 'document', 'text']);
  expect(parts[0][0]).toMatchObject({ text: expect.stringContaining(parties) });
  const prefixes = parts.map((blocks) => Buffer.from(JSON.stringify(blocks.slice(0, -1))));
  expect(prefixes.every((prefix) => prefix.equals(prefixes[0]))).toBe(true);
  expect(parts[0][1]).toHaveProperty('cache_control', { type: 'ephemeral' });
}, 20_000);

it('does not mark the document for caching when a check fits in one part', async () => {
  const parts = await check(1);
  expect(parts).toHaveLength(1);
  expect(parts[0][1]).toMatchObject({ type: 'document' });
  expect(parts[0][1]).not.toHaveProperty('cache_control');
});

it('opts in on smaller parts after the reply to an initially single-part check is cut off', async () => {
  const [first, ...parts] = await check(8, true);
  expect(first[1]).toMatchObject({ type: 'document' });
  expect(first[1]).not.toHaveProperty('cache_control');
  expect(parts.length).toBeGreaterThan(1);
  for (const blocks of parts) {
    expect(blocks[1]).toEqual({ ...first[1], cache_control: { type: 'ephemeral' } });
  }
});
