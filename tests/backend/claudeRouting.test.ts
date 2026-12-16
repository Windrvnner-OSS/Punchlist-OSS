// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { PROVIDER } from '../../src/control';
import { processDeadlines } from '../setup/processDeadlines';
import { claudeTiers } from '../fixtures/claudeTiers';
import { claudeTestService } from './claudeTestService';
import { fakeApi } from './claudeStandIn';

vi.setConfig(processDeadlines('testTimeout'));

describe('the models on offer', () => {
  it('sends each tier to its own model, and the standard one is preselected', async () => {
    const api = fakeApi();
    const service = claudeTestService(api);
    const { fast, standard, thorough } = claudeTiers;
    const listing = await service.models();
    expect(listing.default).toBe(standard);
    for (const model of ['fast', 'standard', 'thorough', thorough]) {
      await service.complete({ model, prompt: 'q' });
    }
    expect(api.sent.map((request) => request.model)).toEqual([fast, standard, thorough, thorough]);
    expect(service.use.byModel).toEqual({ [fast]: 1, [standard]: 1, [thorough]: 2 });
  });

  it('uses service display names for configured models and falls back to an unnamed ID', async () => {
    const { fast, standard, thorough } = claudeTiers;
    const api = fakeApi({
      models: [
        { id: fast, display_name: 'Claude Haiku 5.5' },
        { id: standard, display_name: 'Service Standard' },
        { id: thorough },
        { id: 'unconfigured-id', display_name: 'Unconfigured model' },
      ],
    });
    const service = claudeTestService(api);
    expect((await service.models()).models).toEqual([
      { id: fast, name: 'Claude Haiku 5.5' },
      { id: standard, name: 'Service Standard' },
      { id: thorough, name: thorough },
    ]);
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
    await expect(claudeTestService(fakeApi()).whoami()).rejects.toThrow(`${PROVIDER} does not say who is signed in`);
  });
});
