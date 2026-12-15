/**
 * The connector chosen by `models.service`. The host supplies the current credential through `token`.
 * An opt-in Claude live test can instead use `envKey`. Without either, Claude uses the in-memory stand-in.
 */
import { wrapService, type callLog } from './callLog';
import { StandInService, type ModelService } from './service';
import { claudeService } from './claude';
import { northService } from './north';
import { openAiService } from './openai';
import { cloudClaudeService } from './cloudClaude';
import type { SignInToken } from './signInToken';
import type { Converter } from './convert';
import type { TierEfforts } from './modelEffort';
import { PLAN_ADDRESS } from './chatgptRoute';
import { control, isCloudProvider, type CloudProvider, type Control, type ModelProvider } from '../control';

/**
 * The Claude key from the environment, only on a run that asks for live calls with PUNCHLIST_LIVE=1
 * (npm run e2e:live). A key that is merely set in the shell is never used.
 */
export function envKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.PUNCHLIST_LIVE === '1' ? env.PUNCHLIST_AI_KEY?.trim() || undefined : undefined;
}

/** the model for each tier */
type Tiers = { fast: string; standard: string; thorough: string };

/**
 * The models for a live test run (PUNCHLIST_LIVE=1, no signed-in user): every tier on the fast model to keep paid
 * calls light, unless PUNCHLIST_LIVE_ROUTING=1 asks for each tier's own model. A real run never calls this (#1739).
 */
export function liveModels(env: NodeJS.ProcessEnv, tiers: Tiers): Tiers {
  if (env.PUNCHLIST_LIVE_ROUTING === '1') return tiers;
  return { fast: tiers.fast, standard: tiers.fast, thorough: tiers.fast };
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
  log?: ReturnType<typeof callLog>;
}

export function modelService(o: ModelOptions = {}): { service: ModelService } {
  const config = o.config ?? control;
  const provider = o.service ?? config.models.service;
  const { service } = connectorService(o, config, provider);
  return { service: wrapService(service, undefined, o.log, provider) };
}

function connectorService(o: ModelOptions, c: Control, service: ModelProvider): { service: ModelService } {
  const env = o.env ?? process.env;
  const m = c.models;
  const tiers = { fast: m.fast, standard: m.standard, thorough: m.thorough };
  const efforts = { fast: m.fastEffort, standard: m.standardEffort, thorough: m.thoroughEffort };
  if (isCloudProvider(service)) return cloudModelService(service, o, c);
  if (service === 'north') {
    if (!o.token) throw new Error('The model service needs a sign-in token holder');
    return {
      service: northService({
        address: o.address || m.address, fetch: o.fetch, token: o.token,
        models: tiers,
        hostedTools: c.north.hostedTools, thinking: northThinking(c.north),
        convert: o.convert, timeoutMs: c.timings.modelCall,
      }),
    };
  }
  if (service === 'openai') {
    if (!o.token) throw new Error('The model service needs a sign-in token holder');
    return {
      service: openAiService({
        base: o.address || m.address, fetch: o.fetch, api: m.api, key: o.token,
        models: tiers, efforts, structuredOutputs: m.structuredOutputs,
        convert: o.convert, timeoutMs: c.timings.modelCall,
      }),
    };
  }
  const key = o.token ?? envKey(env);
  if (key) {
    // a signed-in person gets each tier's own model; only the env-key live run is light
    const tiered = signedInTiers(o.token, env, tiers, efforts);
    return { service: claudeService({ key, convert: o.convert, fetch: o.fetch, ...tiered }) };
  }
  // the stand-in names nobody, so the person shown is the PC's signed-in user (no guessed identities)
  return { service: new StandInService(() => '', '') };
}

/** A signed-in person's tiers and efforts as set; the env-key live run uses its light models and no effort. */
function signedInTiers(
  token: unknown, env: NodeJS.ProcessEnv, tiers: Parameters<typeof liveModels>[1], efforts: TierEfforts,
) {
  return token ? { models: tiers, efforts } : { models: liveModels(env, tiers), efforts: undefined };
}

/** North's thinking settings as the service takes them: blank and 0 mean none */
const northThinking = (north: Control['north']) => ({
  ...(north.thinking ? { type: north.thinking } : {}),
  ...(north.thinkingTokenBudget ? { tokenBudget: north.thinkingTokenBudget } : {}),
});

function cloudModelService(provider: CloudProvider, o: ModelOptions, c: Control) {
  if (!o.token) throw new Error('The model service needs a sign-in token holder');
  const models = { fast: c.models.fast, standard: c.models.standard, thorough: c.models.thorough };
  const address = o.address || (provider === 'chatgpt' ? PLAN_ADDRESS : c.models.address);
  const { fastEffort: fast, standardEffort: standard, thoroughEffort: thorough } = c.models;
  const efforts = { fast, standard, thorough };
  const options = { models, key: o.token, convert: o.convert, fetch: o.fetch };
  if (provider === 'gateway' || provider === 'azure' || provider === 'chatgpt') {
    const api = provider === 'gateway' ? c.models.api : 'responses';
    return {
      service: openAiService({
        ...options, efforts, base: address, route: provider, api, timeoutMs: c.timings.modelCall,
        structuredOutputs: c.models.structuredOutputs,
      }),
    };
  }
  const route = provider === 'bedrock' ? { provider, region: c.bedrock.region } as const : { provider } as const;
  const probeModel = provider === 'bedrock' ? c.bedrock.probeModel : undefined;
  return {
    service: cloudClaudeService({
      ...options, route, address, probeModel, efforts,
      structuredOutputs: provider === 'vertex' ? c.vertex.structuredOutputs : undefined,
    }),
  };
}
