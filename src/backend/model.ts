/**
 * The connector chosen by `models.service`. The host supplies the current credential through `token`.
 * An opt-in Claude live test can instead use `envKey`. Without either, Claude uses the in-memory stand-in.
 */
import { StandInService, type ModelService } from './service';
import { claudeService } from './claude';
import { northService } from './north';
import { openAiService } from './openai';
import { cloudClaudeService } from './cloudClaude';
import type { SignInToken } from './signInToken';
import type { Converter } from './convert';
import { PLAN_ADDRESS } from './chatgptRoute';
import { control, isCloudProvider, type CloudProvider, type Control, type ModelProvider } from '../control';

/**
 * The Claude key from the environment, only on a run that asks for live calls with PUNCHLIST_LIVE=1
 * (npm run e2e:live). A key that is merely set in the shell is never used.
 */
export function envKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.PUNCHLIST_LIVE === '1' ? env.PUNCHLIST_AI_KEY?.trim() || undefined : undefined;
}

/**
 * `address` stands in for models.address (the AI check, tests/e2e/ai-check-live.test.ts, takes it from
 * PUNCHLIST_AI_ADDRESS); `fetch` is for tests on a stand-in service.
 */
interface ModelOptions {
  env?: NodeJS.ProcessEnv;
  convert?: Converter;
  token?: SignInToken;
  service?: ModelProvider;
  address?: string;
  fetch?: typeof fetch;
  config?: Control;
}

export function modelService(o: ModelOptions = {}): { service: ModelService } {
  const env = o.env ?? process.env;
  const c = o.config ?? control;
  const service = o.service ?? c.models.service;
  const m = c.models;
  const tiers = { fast: m.fast, standard: m.standard, thorough: m.thorough };
  if (isCloudProvider(service)) return cloudModelService(service, o, c);
  if (service === 'north') {
    if (!o.token) throw new Error('The model service needs a sign-in token holder');
    return {
      service: northService({
        address: o.address || m.address, fetch: o.fetch, token: o.token,
        models: tiers,
        hostedTools: c.north.hostedTools, convert: o.convert, timeoutMs: c.timings.modelCall,
      }),
    };
  }
  if (service === 'openai') {
    if (!o.token) throw new Error('The model service needs a sign-in token holder');
    return {
      service: openAiService({
        base: o.address || m.address, fetch: o.fetch, api: m.api, key: o.token,
        models: tiers,
        convert: o.convert, timeoutMs: c.timings.modelCall,
      }),
    };
  }
  const key = o.token ?? envKey(env);
  if (key) {
    const routing = env.PUNCHLIST_LIVE_ROUTING === '1';
    return { service: claudeService({ key, convert: o.convert, fetch: o.fetch, routing, models: tiers }) };
  }
  // the stand-in names nobody, so the person shown is the PC's signed-in user (no guessed identities)
  return { service: new StandInService(() => '', '') };
}

function cloudModelService(provider: CloudProvider, o: ModelOptions, c: Control) {
  if (!o.token) throw new Error('The model service needs a sign-in token holder');
  const models = { fast: c.models.fast, standard: c.models.standard, thorough: c.models.thorough };
  const address = o.address || (provider === 'chatgpt' ? PLAN_ADDRESS : c.models.address);
  const options = { models, key: o.token, convert: o.convert, fetch: o.fetch };
  if (provider === 'gateway' || provider === 'azure' || provider === 'chatgpt') {
    const api = provider === 'gateway' ? c.models.api : 'responses';
    return {
      service: openAiService({ ...options, base: address, route: provider, api, timeoutMs: c.timings.modelCall }),
    };
  }
  const route = provider === 'bedrock' ? { provider, region: c.bedrock.region } as const : { provider } as const;
  const probeModel = provider === 'bedrock' ? c.bedrock.probeModel : undefined;
  return {
    service: cloudClaudeService({ ...options, route, address, probeModel }),
  };
}
