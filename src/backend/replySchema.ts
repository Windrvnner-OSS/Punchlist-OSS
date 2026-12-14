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

type JsonSchema = Record<string, unknown>;
/** Bedrock's own limits on one structured-output schema (its structured-output guide). */
const BEDROCK_OPTIONAL_MAX = 12;
const BEDROCK_UNION_MAX = 16;

/** Every object schema in a JSON schema, nested ones and definitions included. */
function objectsOf(node: unknown): JsonSchema[] {
  if (!node || typeof node !== 'object') return [];
  const children = Object.values(node).flatMap(objectsOf);
  const own = !Array.isArray(node) && (node as JsonSchema).type === 'object' ? [node as JsonSchema] : [];
  return [...own, ...children];
}

/** A property that may be one of several types: a type list, or `anyOf`. */
const unionTyped = (property: unknown) =>
  !!property && typeof property === 'object' && (Array.isArray((property as JsonSchema).type)
    || Array.isArray((property as JsonSchema).anyOf));

/**
 * What in a reply contract breaks Bedrock's structured-output limits, as Bedrock's structured-output guide states
 * them: every object sets `additionalProperties` to false, and a schema holds at most 12 optional properties and at
 * most 16 union-typed ones, counted across all its objects. Empty when the contract keeps within them.
 */
export function bedrockSchemaProblems(schema: ZodType): string[] {
  const objects = objectsOf(z.toJSONSchema(schema));
  const properties = objects.map((object) => (object.properties ?? {}) as JsonSchema);
  const optional = objects.reduce((sum, object, i) => {
    const required = new Set((object.required ?? []) as string[]);
    return sum + Object.keys(properties[i]).filter((name) => !required.has(name)).length;
  }, 0);
  const unions = properties.flatMap(Object.values).filter(unionTyped).length;
  return [
    ...(objects.some((object) => object.additionalProperties !== false)
      ? ['an object does not set additionalProperties to false'] : []),
    ...(optional > BEDROCK_OPTIONAL_MAX ? [`${optional} optional properties, more than ${BEDROCK_OPTIONAL_MAX}`] : []),
    ...(unions > BEDROCK_UNION_MAX ? [`${unions} union-typed properties, more than ${BEDROCK_UNION_MAX}`] : []),
  ];
}
