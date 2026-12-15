/** The reasoning effort set for the tier whose model is `model`; none when blank (Decision in docs/decisions.md). */
export type TierEfforts = { fast?: string; standard?: string; thorough?: string };

export function effortForModel(
  models: { fast: string; standard: string; thorough: string }, efforts: TierEfforts | undefined, model: unknown,
): string | undefined {
  const tiers = ['fast', 'standard', 'thorough'] as const;
  return tiers.map((tier) => (models[tier] === model ? efforts?.[tier] : undefined)).find(Boolean);
}
