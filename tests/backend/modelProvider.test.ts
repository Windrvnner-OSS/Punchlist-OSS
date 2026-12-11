// @vitest-environment node
import { expect, it } from 'vitest';
import { envKey, liveModels, modelService } from '../../src/backend/model';
import { StandInService } from '../../src/backend/service';
import { fakeApi } from './claudeStandIn';

it('runs on Claude when a key is in the environment of a live run, every tier on the fast model', async () => {
  expect(modelService({ env: {} }).service).toBeInstanceOf(StandInService);
  const blankKey = { PUNCHLIST_LIVE: '1', PUNCHLIST_AI_KEY: '  ' };
  expect(modelService({ env: blankKey }).service).toBeInstanceOf(StandInService);
  const claude = modelService({
    env: { PUNCHLIST_LIVE: '1', PUNCHLIST_AI_KEY: 'test-key-not-real' },
    fetch: fakeApi().fetch,
  });
  // only the Claude connector counts its use
  expect(claude.service).toHaveProperty('use');
  const models = await claude.service.models();
  expect(models.fast).toBeTruthy();
  expect([models.standard, models.thorough]).toEqual([models.fast, models.fast]);
});

// a key merely set in the shell made every check run paid calls; only a run that asks with PUNCHLIST_LIVE=1 uses it
it('never uses a key from the environment unless the run asks for live calls', () => {
  for (const live of [undefined, '', '0', 'true', ' 1']) {
    const env = { PUNCHLIST_AI_KEY: 'test-key-not-real', ...(live === undefined ? {} : { PUNCHLIST_LIVE: live }) };
    expect(envKey(env)).toBeUndefined();
    expect(modelService({ env }).service).toBeInstanceOf(StandInService);
  }
  expect(envKey({ PUNCHLIST_LIVE: '1', PUNCHLIST_AI_KEY: ' test-key-not-real ' })).toBe('test-key-not-real');
});

it('runs on North when the control file says so, whatever key is in the environment', () => {
  const token = { get: async () => 't', refused: () => {} };
  // only the North connector lists its own hosted tools
  expect(modelService({ env: { PUNCHLIST_AI_KEY: 'test-key-not-real' }, service: 'north', token }).service)
    .toHaveProperty('agentTools');
  expect(() => modelService({ service: 'north' })).toThrow(/token/);
});

it('runs on the OpenAI-compatible server when the control file says so, signed in with its key', () => {
  const token = { get: async () => 't', refused: () => {} };
  const { service } = modelService({ env: { PUNCHLIST_AI_KEY: 'test-key-not-real' }, service: 'openai', token });
  expect(service).not.toBeInstanceOf(StandInService);
  expect(service).not.toHaveProperty('use');
  expect(service).not.toHaveProperty('agentTools');
  expect(() => modelService({ service: 'openai' })).toThrow(/token/);
});

const TIERS = { fast: 'f-model', standard: 's-model', thorough: 't-model' };

// the fast-tier shortcut is for paid live checks; a signed-in run uses each tier's own model (#1739)
it('liveModels sends every tier to the fast model unless live routing is asked for', () => {
  expect(liveModels({}, TIERS)).toEqual({ fast: 'f-model', standard: 'f-model', thorough: 'f-model' });
  expect(liveModels({ PUNCHLIST_LIVE_ROUTING: '1' }, TIERS)).toEqual(TIERS);
});

it('a live env-key run lists one model, and a signed-in Claude run lists all three', async () => {
  const live = { PUNCHLIST_LIVE: '1', PUNCHLIST_AI_KEY: 'test-key-not-real' };
  const fetch = fakeApi().fetch;
  const light = (await modelService({ env: live, fetch }).service.models()).models;
  expect(light).toHaveLength(1);
  const token = { get: async () => 'test-key-not-real', refused: () => {} };
  const signedIn = (await modelService({ env: live, token, service: 'claude', fetch }).service.models()).models;
  expect(signedIn).toHaveLength(3);
});

// the outbound request, not just the model list: a live env-key run is light unless routing is asked for
it('a live env-key run sends the thorough tier to Haiku, or to Opus with PUNCHLIST_LIVE_ROUTING=1', async () => {
  const live = { PUNCHLIST_LIVE: '1', PUNCHLIST_AI_KEY: 'test-key-not-real' };
  const modelSent = async (env: NodeJS.ProcessEnv) => {
    const api = fakeApi();
    await modelService({ env, fetch: api.fetch }).service.complete({ model: 'thorough', prompt: 'q' });
    return api.sent.map((body) => body.model);
  };
  expect(await modelSent(live)).toEqual(['claude-haiku-5-5']);
  expect(await modelSent({ ...live, PUNCHLIST_LIVE_ROUTING: '1' })).toEqual(['claude-opus-5-5']);
});
