/** The reasoning effort set for the tier whose model is `model`; none when blank (Decision in docs/decisions.md). */
export type TierEfforts = { fast?: string; standard?: string; thorough?: string };
type Tiers = { fast: string; standard: string; thorough: string };

export function effortForModel(models: Tiers, efforts: TierEfforts | undefined, model: unknown): string | undefined {
  const tiers = ['fast', 'standard', 'thorough'] as const;
  return tiers.map((tier) => (models[tier] === model ? efforts?.[tier] : undefined)).find(Boolean);
}

/** where each API takes the effort: the Responses API, chat completions and the Messages API each have their own */
const FIELD = {
  responses: (effort: string) => ({ reasoning: { effort } }),
  chat: (effort: string) => ({ reasoning_effort: effort }),
  claude: (effort: string) => ({ output_config: { effort } }),
};

/** The request with the effort of its model set in the API's own field; unchanged when the tier's effort is blank. */
export function withEffort<T extends { model?: unknown; output_config?: object }>(
  request: T, service: { models: Tiers; efforts?: TierEfforts }, api: keyof typeof FIELD,
): T {
  const effort = effortForModel(service.models, service.efforts, request.model);
  if (!effort) return request;
  const field = FIELD[api](effort);
  return { ...request, ...field, ...(api === 'claude' ? { output_config: { ...request.output_config, effort } } : {}) };
}
