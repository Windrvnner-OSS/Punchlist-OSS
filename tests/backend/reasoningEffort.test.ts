// @vitest-environment node
// The per-tier reasoning effort setting: blank sends nothing; set, it goes in each API's own field.
import { describe, expect, it } from 'vitest';
import { checkControl, control } from '../../src/control';
import { openAiService } from '../../src/backend/openai';
import { fakeServer } from './openaiStandIn';
import { planServer, signedIn } from './chatgptStandIn';

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const open = (api: ReturnType<typeof fakeServer>, more: Partial<Parameters<typeof openAiService>[0]> = {}) =>
  openAiService({ base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch: api.fetch, maxRetries: 0, retryMs: 1, ...more });

describe('the reasoning effort setting', () => {
  it('is blank by default for every tier', () => {
    expect([control.models.fastEffort, control.models.standardEffort, control.models.thoroughEffort]).toEqual(['', '', '']);
  });

  it('sends no reasoning field on either API when the tier has none', async () => {
    const api = fakeServer({ replies: [{ text: 'a' }, { text: 'b' }] });
    await open(api).complete({ model: 'standard', prompt: 'x' });
    await open(api, { api: 'chat' }).complete({ model: 'standard', prompt: 'x' });
    for (const call of api.sent) {
      expect(call.body).not.toHaveProperty('reasoning');
      expect(call.body).not.toHaveProperty('reasoning_effort');
    }
  });

  it('sends the tier\'s effort as reasoning.effort on the Responses API', async () => {
    const api = fakeServer({ replies: [{ text: 'a' }, { text: 'b' }] });
    const s = open(api, { efforts: { fast: 'minimal', thorough: 'high' } });
    await s.complete({ model: 'thorough', prompt: 'x' });
    await s.complete({ model: 'standard', prompt: 'x' });
    expect(api.sent[0].body.reasoning).toEqual({ effort: 'high' });
    expect(api.sent[1].body).not.toHaveProperty('reasoning');
  });

  it('sends it as reasoning_effort on chat completions', async () => {
    const api = fakeServer({ replies: [{ text: 'a' }] });
    await open(api, { api: 'chat', efforts: { fast: 'low' } }).complete({ model: 'fast', prompt: 'x' });
    expect(api.sent[0].body.reasoning_effort).toBe('low');
    expect(api.sent[0].body).not.toHaveProperty('reasoning');
  });

  it('sends it on the ChatGPT account route too', async () => {
    const server = planServer([{ text: 'a' }]);
    const s = openAiService({
      base: 'https://plan.example.test/v1', key: signedIn(), models: { fast: 'plan-small', standard: 'plan-mid', thorough: 'plan-large' },
      fetch: server.fetch, route: 'chatgpt', maxRetries: 1, retryMs: 1, efforts: { standard: 'low' },
    });
    await s.complete({ model: 'standard', prompt: 'x' });
    expect(server.sent.find((c) => c.path === '/v1/responses')?.body.reasoning).toEqual({ effort: 'low' });
  });

  it('accepts a blank or lower-case effort and names a bad one', () => {
    const with_ = (value: string) => ({ ...control, models: { ...control.models, fastEffort: value } });
    expect(checkControl(with_('medium'))).toEqual([]);
    expect(checkControl(with_(''))).toEqual([]);
    expect(checkControl(with_('High 5'))).toEqual(['models.fastEffort must be lower-case letters, like medium.']);
  });
});
