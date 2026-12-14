/**
 * A reply contract sent to the service as a native schema, in each provider's own request field. The JSON schema is
 * built by zod (`z.toJSONSchema`); Claude's is built by the Anthropic SDK's `zodOutputFormat`, which shapes it to what
 * Claude's structured outputs take. A connector that is given no schema sends none of these fields.
 */
import { z, type ZodType } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';

/** The name the OpenAI json_schema format requires; every reply contract goes under this one. */
const SCHEMA_NAME = 'reply';

const openAiSchema = (schema: ZodType) => ({ name: SCHEMA_NAME, strict: true, schema: z.toJSONSchema(schema) });

/** The OpenAI Responses API field: `text.format`. */
export const responsesFormat = (schema: ZodType | undefined) =>
  (schema ? { text: { format: { type: 'json_schema', ...openAiSchema(schema) } } } : {});

/** The chat completions field: `response_format`. */
export const chatFormat = (schema: ZodType | undefined) =>
  (schema ? { response_format: { type: 'json_schema', json_schema: openAiSchema(schema) } } : {});

/** Claude's field, on the Anthropic API, Bedrock InvokeModel and Vertex alike: `output_config.format`. */
export function claudeFormat(schema: ZodType | undefined) {
  if (!schema) return {};
  const { type, schema: jsonSchema } = zodOutputFormat(schema);
  return { output_config: { format: { type, schema: jsonSchema } } };
}
