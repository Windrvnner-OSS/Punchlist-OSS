// @vitest-environment node
// North's `thinking` setting on POST /v1/chat: the ReasoningOptions schema in North's OpenAPI gives it `type`
// ('enabled' or 'disabled') and `token_budget` (an integer from 1). Blank sends nothing.
import { afterEach, describe, expect, it } from 'vitest';
import { checkControl, control } from '../../src/control';
import { modelService } from '../../src/backend/model';
import { northService } from '../../src/backend/north';
import { tokenHolder } from '../../src/backend/signInToken';
import { northStandIn } from './northStandIn';

const TIERS = { fast: 'model-fast', standard: 'model-standard', thorough: 'model-thorough' };
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function chatsWith(thinking?: { type?: 'enabled' | 'disabled'; tokenBudget?: number }) {
  const north = await northStandIn({ answer: () => 'ok' });
  closers.push(north.close);
  const token = tokenHolder({ waitMs: 2000, token: 'good-token' });
  const service = northService({ address: north.address, token, models: TIERS, sleep: async () => {}, thinking });
  await service.complete({ model: 'standard', prompt: 'q' });
  return north.chats;
}

describe('the thinking setting for North', () => {
  it('is blank by default', () => {
    expect([control.north.thinking, control.north.thinkingTokenBudget]).toEqual(['', 0]);
  });

  it('sends nothing when blank', async () => {
    expect(await chatsWith()).toHaveLength(1);
    expect((await chatsWith())[0]).not.toHaveProperty('thinking');
  });

  it('sends the on/off switch and the token budget, each only when set', async () => {
    expect((await chatsWith({ type: 'disabled' }))[0].thinking).toEqual({ type: 'disabled' });
    expect((await chatsWith({ tokenBudget: 2048 }))[0].thinking).toEqual({ token_budget: 2048 });
    expect((await chatsWith({ type: 'enabled', tokenBudget: 2048 }))[0].thinking)
      .toEqual({ type: 'enabled', token_budget: 2048 });
  });

  it('reaches North from the control file', async () => {
    const north = await northStandIn({ answer: () => 'ok' });
    closers.push(north.close);
    const config = { ...control, models: { ...control.models, service: 'north' as const, address: north.address },
      north: { ...control.north, thinking: 'enabled' as const, thinkingTokenBudget: 512 } };
    const token = tokenHolder({ waitMs: 2000, token: 'good-token' });
    await modelService({ config, token }).service.complete({ model: 'standard', prompt: 'q' });
    expect(north.chats[0].thinking).toEqual({ type: 'enabled', token_budget: 512 });
  });

  it('is checked: a budget is a whole number, a mode is one of the two', () => {
    const north = (change: object) => ({ ...control, north: { ...control.north, ...change } });
    expect(checkControl(north({ thinking: 'enabled', thinkingTokenBudget: 1 }))).toEqual([]);
    expect(checkControl(north({ thinkingTokenBudget: -1 }))).toHaveLength(1);
    expect(checkControl(north({ thinking: 'maybe' }))).toHaveLength(1);
  });
});
