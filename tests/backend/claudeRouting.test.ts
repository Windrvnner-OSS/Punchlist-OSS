// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { SERVICE } from '../../src/control';
import { processTimeout } from '../deadlines';
import { claudeTiers } from '../fixtures/claudeTiers';
import { claudeTestService } from './claudeTestService';
import { fakeApi } from './claudeStandIn';

vi.setConfig({ testTimeout: processTimeout });

describe('the models on offer', () => {
  it('sends each tier to its own model, and the standard one is preselected', async () => {
    const api = fakeApi();
    const service = claudeTestService(api, { models: claudeTiers });
    const { fast, standard, thorough } = claudeTiers;
    const listing = await service.models();
    expect(listing.models).toEqual([fast, standard, thorough].map((id) => ({ id, name: id })));
    expect(listing.default).toBe(standard);
    for (const model of ['fast', 'standard', 'thorough', thorough]) {
      await service.complete({ model, prompt: 'q' });
    }
    expect(api.sent.map((request) => request.model)).toEqual([fast, standard, thorough, thorough]);
    expect(service.use.byModel).toEqual({ [fast]: 1, [standard]: 1, [thorough]: 2 });
  });

  it('routes custom IDs unchanged and lists a shared tier ID only once', async () => {
    const api = fakeApi();
    const shared = 'custom-shared-id';
    const thorough = 'custom-thorough-id';
    const service = claudeTestService(api, { models: { fast: shared, standard: shared, thorough } });
    const explicit = 'custom-explicit-id';
    await service.complete({ model: explicit, prompt: 'q' });
    await service.complete({ model: 'standard', prompt: 'q' });
    expect(api.sent.map((request) => request.model)).toEqual([explicit, shared]);
    expect((await service.models()).models).toEqual([shared, thorough].map((id) => ({ id, name: id })));
  });

  it('whoami names the person given, and fails without one so the PC user is used', async () => {
    await expect(claudeTestService(fakeApi(), { who: 'adoe' }).whoami()).resolves.toEqual({ name: 'adoe' });
    await expect(claudeTestService(fakeApi()).whoami()).rejects.toThrow(`${SERVICE} does not say who is signed in`);
  });
});
