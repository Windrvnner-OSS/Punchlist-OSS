/**
 * Whether Bedrock takes native structured output (`output_config.format`) on InvokeModel for a Claude model. The
 * source is each model's published Bedrock model card (docs.aws.amazon.com/bedrock/latest/userguide/model-card-
 * anthropic-claude-<model>.html): a model is listed here when its card lists "Structured outputs" as supported on the
 * bedrock-runtime endpoint and its Invoke API cell as supported. Cards without it (Claude Sonnet 4, Opus 4.1,
 * Claude 3 Haiku, and Mythos 5 on bedrock-runtime) are left out. An id that names no Claude (an opaque id) is not
 * restricted by a card, so it gets the format; a Claude id with no card listing gets none.
 */
const SUPPORTED_BY_CARD: ReadonlySet<string> = new Set([
  'claude-fable-5-2', 'claude-mythos-5-2', 'claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5',
  'claude-fable-5-1', 'claude-mythos-5-1', 'claude-opus-5', 'claude-sonnet-5', 'claude-fable-5',
  'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5',
  'claude-opus-4-5', 'claude-sonnet-4-5',
]);

export function bedrockTakesStructuredOutput(modelId: string): boolean {
  if (!modelId.includes('claude-')) return true;
  // regional prefixes ("us.", "global.", "anthropic."), release dates and Bedrock revisions ("-v1:0") are dropped
  const named = /(claude-[a-z]+(?:-\d+){1,2}?)(?:-\d{8})?(?:-v\d+)?(?::\d+)?$/.exec(modelId)?.[1];
  return named !== undefined && SUPPORTED_BY_CARD.has(named);
}
