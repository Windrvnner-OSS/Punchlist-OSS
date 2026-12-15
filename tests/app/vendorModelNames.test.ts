import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { chained } from '../../src/domain/errors';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { fakeApi } from '../backend/claudeStandIn';
import { claudeTestService } from '../backend/claudeTestService';
import { claudeTiers } from '../fixtures/claudeTiers';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import type { ModelService } from '../../src/backend/service';
import { nodeSession } from '../../src/backend/session';
import { tokenHolder } from '../../src/backend/signInToken';
import { Mem } from '../adapters/memRepo';
import { northStandIn } from '../backend/northStandIn';
import { serviceNameProblems, srcSources } from './vendorNamesKit';
// @ts-expect-error the script is plain JavaScript
import { decisionEntries } from '../../scripts/allowance.mjs';

vi.setConfig(processDeadlines('testTimeout'));

const vendorTiers = { fast: 'gpt-model', standard: 'gpt-plain', thorough: 'gpt-plain' };
const allTiers = { fast: true, standard: true, thorough: true };

async function shownModels(service: Pick<ModelService, 'models' | 'whoami'>, picker = allTiers) {
  const loaded = await nodeSession({ service, local: new Mem(), picker }).load();
  if (!loaded.ok) throw chained(loaded.error.message, loaded.error);
  return loaded.value.models;
}

describe('the service name in app, CLI and host text, and the shown model list', () => {
  it('accounts for each default service name in app, CLI, and host code', () => {
    const allowance = JSON.parse(readFileSync('scripts/vendor-names-allowance.json', 'utf8'));
    const options = {
      decisions: decisionEntries(readFileSync('docs/decisions.md', 'utf8')),
      verified: JSON.parse(readFileSync('scripts/verified-decisions.json', 'utf8')),
    };
    expect(serviceNameProblems(srcSources(), (file) => readFileSync(file, 'utf8'), allowance, options)).toEqual([]);
  });

  it('uses tier labels for known models and for a custom identifier', async () => {
    const api = fakeApi();
    const routed = claudeTestService(api, { who: 'Tester' });
    expect(await shownModels(routed)).toEqual([
      { id: claudeTiers.fast, name: 'Fast' },
      { id: claudeTiers.standard, name: 'Standard' },
      { id: claudeTiers.thorough, name: 'Thorough' },
    ]);

    const custom = claudeTestService(api, {
      who: 'Tester',
      models: { ...claudeTiers, fast: 'claude-custom' },
    });
    expect(await shownModels(custom)).toEqual([
      { id: 'claude-custom', name: 'Fast' },
      { id: claudeTiers.standard, name: 'Standard' },
      { id: claudeTiers.thorough, name: 'Thorough' },
    ]);
  });

  it('uses the first enabled tier for a shared provider identifier', async () => {
    const service = openAiService({
      base: 'https://models.example/v1/', key: 'test', who: 'Tester', models: vendorTiers,
    });
    expect(await shownModels(service)).toEqual([
      { id: 'gpt-model', name: 'Fast' }, { id: 'gpt-plain', name: 'Standard' },
    ]);
    expect(await shownModels(service, { ...allTiers, standard: false })).toEqual([
      { id: 'gpt-model', name: 'Fast' }, { id: 'gpt-plain', name: 'Thorough' },
    ]);
  });

  it('uses tier labels for returned model metadata', async () => {
    const north = await northStandIn({
      models: [{ name: 'gpt-model', display_name: 'GPT Model' }, { name: 'gpt-plain' }],
    });
    try {
      const token = tokenHolder({ token: 'good-token' });
      const service = northService({ address: north.address, token, models: vendorTiers });
      expect(await shownModels(service)).toEqual([
        { id: 'gpt-model', name: 'Fast' }, { id: 'gpt-plain', name: 'Standard' },
      ]);
    } finally {
      await north.close();
    }
  });
});
