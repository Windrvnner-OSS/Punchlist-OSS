// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CLAUDE_MODELS, claudeService } from '../../src/backend/claude';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import type { ModelService } from '../../src/backend/service';
import { nodeSession } from '../../src/backend/session';
import { tokenHolder } from '../../src/backend/signInToken';
import { Mem } from '../adapters/memRepo';
import { screenVendorMatches, srcSources, VENDOR } from './vendorNamesKit';
// @ts-expect-error the script is plain JavaScript
import { allowanceProblems, decisionEntries } from '../../scripts/allowance.mjs';

const vendorTiers = { fast: 'gpt-model', standard: 'gpt-plain', thorough: 'gpt-plain' };
const allTiers = { fast: true, standard: true, thorough: true };

async function shownModels(service: Pick<ModelService, 'models' | 'whoami'>, picker = allTiers) {
  const loaded = await nodeSession({ service, local: new Mem(), picker }).load();
  if (!loaded.ok) throw new Error(loaded.error.message);
  for (const model of loaded.value.models) expect(model.name).not.toMatch(VENDOR);
  return loaded.value.models;
}

describe('vendor names in screen code and in the shown model list', () => {
  it('accounts for each vendor name in screen code', () => {
    const found = screenVendorMatches(srcSources(), (file) => readFileSync(file, 'utf8'));
    const allowance = JSON.parse(readFileSync('scripts/vendor-names-allowance.json', 'utf8'));
    const options = {
      decisions: decisionEntries(readFileSync('docs/decisions.md', 'utf8')),
      verified: JSON.parse(readFileSync('scripts/verified-decisions.json', 'utf8')),
    };
    expect(allowanceProblems(found, allowance, options)).toEqual([]);
  });

  it('uses tier labels for known models and for a custom identifier', async () => {
    const routed = claudeService({ key: 'test', who: 'Tester', routing: true });
    expect(await shownModels(routed)).toEqual([
      { id: CLAUDE_MODELS.fast, name: 'Fast' },
      { id: CLAUDE_MODELS.standard, name: 'Standard' },
      { id: CLAUDE_MODELS.thorough, name: 'Thorough' },
    ]);

    const custom = claudeService({
      key: 'test', who: 'Tester',
      models: { ...CLAUDE_MODELS, fast: 'claude-custom' },
    });
    expect(await shownModels(custom)).toEqual([{ id: 'claude-custom', name: 'Fast' }]);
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

  it.each([false, true])('uses tier labels for returned model metadata (legacy: %s)', async (legacy) => {
    const service = northService({
      address: 'https://models.example', token: tokenHolder({ token: 'test' }), models: vendorTiers,
      fetch: async (input) => {
        const route = new URL(String(input)).pathname;
        if (route === '/api/v1/users/me') return Response.json({ first_name: 'Tester' });
        if (legacy && route === '/api/v1/models') return Response.json([{ id: 'gpt-model' }, { id: 'gpt-plain' }]);
        if (route === '/api/v2/models') {
          if (legacy) return new Response(null, { status: 404 });
          return Response.json({ data: [{ name: 'gpt-model', display_name: 'GPT Model' }, { name: 'gpt-plain' }] });
        }
        throw new Error(`Unexpected model service route: ${route}`);
      },
    });
    expect(await shownModels(service)).toEqual([
      { id: 'gpt-model', name: 'Fast' }, { id: 'gpt-plain', name: 'Standard' },
    ]);
  });
});
