/**
 * The JSON Schema a model's reply is constrained to. Anthropic, Bedrock and Vertex AI Claude take it through the
 * installed Anthropic SDK's `jsonSchemaOutputFormat`, which closes every object. OpenAI's strict mode needs each
 * schema written closed (`additionalProperties: false`) with every property required and an optional one as a union
 * with null (OpenAI's Structured Outputs guide), so `replySchemas.ts` states its schemas that way.
 */
import { jsonSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/json-schema';

export type ReplySchema = Record<string, unknown>;

/**
 * The Messages API field for a reply schema (Anthropic's structured-outputs page): `output_config.format`, built by
 * the installed SDK's own `jsonSchemaOutputFormat`, which closes every object as the page requires. The same field is
 * documented for Bedrock InvokeModel and Vertex AI rawPredict.
 */
export const anthropicFormat = (schema: ReplySchema) => {
  const { type, schema: closed } = jsonSchemaOutputFormat(schema as Parameters<typeof jsonSchemaOutputFormat>[0]);
  return { output_config: { format: { type, schema: closed } } };
};
