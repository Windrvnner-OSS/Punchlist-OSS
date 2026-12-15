/**
 * Whether Bedrock takes native structured output (`output_config.format`) for a Claude model: a copy of the model
 * catalog of vercel/ai packages/amazon-bedrock/src/amazon-bedrock-model-catalog.ts (Apache-2.0, commit a3cec8f):
 * the `nativeStructuredOutput` cell of each listed Claude row (:176-350, :780-940) and, for an id not listed, the rule
 * of `getUnlistedClaudeStructuredOutput` (:1253-1330) over `unlistedClaudeStructuredOutput`. Legacy Claude ids and
 * ids that name no Claude (opaque ids) are not restricted by the catalog, so they get the format; a Claude id the
 * catalog does not name gets none.
 */
const LISTED: Readonly<Record<string, boolean>> = {
  'anthropic.claude-v2': true,
  'anthropic.claude-v2:1': true,
  'anthropic.claude-instant-v1': true,
  'anthropic.claude-sonnet-5': true,
  'anthropic.claude-sonnet-5-5': true,
  'anthropic.claude-haiku-5-5': true,
  'anthropic.claude-fable-5': false,
  'anthropic.claude-fable-5-1': false,
  'anthropic.claude-fable-5-2': false,
  'anthropic.claude-opus-5': true,
  'anthropic.claude-opus-5-5': true,
  'anthropic.claude-opus-4-8': false,
  'anthropic.claude-opus-4-7': false,
  'anthropic.claude-opus-4-6-v1': true,
  'anthropic.claude-sonnet-4-6-v1': false,
  'anthropic.claude-opus-4-5-20251101-v1:0': true,
  'anthropic.claude-haiku-4-5-20251001-v1:0': false,
  'anthropic.claude-sonnet-4-5-20250929-v1:0': true,
  'anthropic.claude-sonnet-4-20250514-v1:0': true,
  'anthropic.claude-opus-4-20250514-v1:0': true,
  'anthropic.claude-opus-4-1-20250805-v1:0': true,
  'anthropic.claude-3-7-sonnet-20250219-v1:0': true,
  'anthropic.claude-3-5-sonnet-20240620-v1:0': true,
  'anthropic.claude-3-5-sonnet-20241022-v2:0': true,
  'anthropic.claude-3-5-haiku-20241022-v1:0': true,
  'anthropic.claude-3-sonnet-20240229-v1:0': true,
  'anthropic.claude-3-haiku-20240307-v1:0': true,
  'anthropic.claude-3-opus-20240229-v1:0': true,
  'us.anthropic.claude-3-sonnet-20240229-v1:0': true,
  'us.anthropic.claude-3-opus-20240229-v1:0': true,
  'us.anthropic.claude-3-haiku-20240307-v1:0': true,
  'us.anthropic.claude-3-5-sonnet-20240620-v1:0': true,
  'us.anthropic.claude-3-5-haiku-20241022-v1:0': true,
  'us.anthropic.claude-3-5-sonnet-20241022-v2:0': true,
  'us.anthropic.claude-3-7-sonnet-20250219-v1:0': true,
  'us.anthropic.claude-sonnet-5': true,
  'us.anthropic.claude-sonnet-5-5': true,
  'us.anthropic.claude-haiku-5-5': true,
  'us.anthropic.claude-fable-5': false,
  'us.anthropic.claude-fable-5-1': false,
  'us.anthropic.claude-fable-5-2': false,
  'us.anthropic.claude-opus-5': true,
  'us.anthropic.claude-opus-5-5': true,
  'us.anthropic.claude-opus-4-8': false,
  'us.anthropic.claude-opus-4-7': false,
  'us.anthropic.claude-opus-4-6-v1': true,
  'us.anthropic.claude-sonnet-4-6-v1': false,
  'us.anthropic.claude-opus-4-5-20251101-v1:0': true,
  'us.anthropic.claude-sonnet-4-5-20250929-v1:0': true,
  'us.anthropic.claude-sonnet-4-20250514-v1:0': true,
  'us.anthropic.claude-opus-4-20250514-v1:0': true,
  'us.anthropic.claude-opus-4-1-20250805-v1:0': true,
  'us.anthropic.claude-haiku-4-5-20251001-v1:0': false,
  'global.anthropic.claude-fable-5-1': false,
  'global.anthropic.claude-fable-5-2': false,
};

/** the Claude names an unlisted id is matched to, by name (the catalog's `unlistedClaudeStructuredOutput`) */
const UNLISTED: Readonly<Record<string, boolean>> = {
  'claude-opus-4': true,
  'claude-sonnet-4': true,
  'claude-opus-4-1': true,
  'claude-opus-4-5': true,
  'claude-sonnet-4-5': true,
  'claude-haiku-4-5': false,
  'claude-opus-4-6': true,
  'claude-sonnet-4-6': false,
  'claude-opus-4-7': false,
  'claude-opus-4-8': false,
  'claude-opus-5': true,
  'claude-sonnet-5': true,
  'claude-opus-5-5': true,
  'claude-sonnet-5-5': true,
  'claude-haiku-5-5': true,
  'claude-fable-5': false,
  'claude-fable-5-1': false,
  'claude-fable-5-2': false,
};

export function bedrockTakesStructuredOutput(modelId: string): boolean {
  if (Object.prototype.hasOwnProperty.call(LISTED, modelId)) return LISTED[modelId];
  // legacy Claude ids and ids that name no Claude are not restricted by the catalog
  if (!modelId.includes('claude-') || /claude-(?:instant|v?2|3)(?=[-.:]|$)/.test(modelId)) return true;
  // regional prefixes, release dates and Bedrock revisions are dropped; Claude 4 minor versions take more suffixes
  const canonical = /claude-[a-z]+-4-\d{1,2}(?=[-.:]|$)/.exec(modelId)?.[0]
    ?? /(claude-[a-z]+-\d+(?:-\d{1,2})?)(?:-\d{8})?(?:-v\d+)?(?=[:.]|$)/.exec(modelId)?.[1];
  return canonical !== undefined && Object.prototype.hasOwnProperty.call(UNLISTED, canonical)
    ? UNLISTED[canonical]
    : false;
}
