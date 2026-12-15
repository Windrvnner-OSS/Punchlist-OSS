/**
 * The JSON Schema a model's reply is constrained to. Anthropic, Bedrock and Vertex AI Claude take it through the
 * installed Anthropic SDK's `jsonSchemaOutputFormat`. OpenAI's client is not installed, so `strictOpenAiSchema` is a
 * reduced copy of openai/openai-node src/lib/transform.ts `ensureStrictJsonSchema` (Apache-2.0): it closes objects,
 * lists every property as required and throws on an optional property that is not nullable, as the source does. The
 * app's schemas hold objects, arrays, strings, enums and null unions; a keyword outside that set throws.
 */
import { jsonSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/json-schema';

export type ReplySchema = Record<string, unknown>;
type Node = Record<string, any>;

/**
 * The Messages API field for a reply schema (Anthropic's structured-outputs page): `output_config.format`, built by
 * the installed SDK's own `jsonSchemaOutputFormat`, which closes every object as the page requires. The same field is
 * documented for Bedrock InvokeModel and Vertex AI rawPredict.
 */
export const anthropicFormat = (schema: ReplySchema) => {
  const { type, schema: closed } = jsonSchemaOutputFormat(schema as Parameters<typeof jsonSchemaOutputFormat>[0]);
  return { output_config: { format: { type, schema: closed } } };
};

/** keywords of the OpenAI source's unsupported list that the app's schemas could carry; each throws */
const OPENAI_UNSUPPORTED = [
  '$ref', '$defs', 'allOf', 'not', 'if', 'then', 'else', 'patternProperties', 'additionalItems',
];

/** openai-node strict transform: every object closed, every property required, an optional one must be nullable */
export function strictOpenAiSchema(schema: ReplySchema): ReplySchema {
  const copy = JSON.parse(JSON.stringify(schema)) as Node;
  strictNode(copy, []);
  return copy;
}

/** the keywords and shapes the OpenAI source rejects for a strict schema */
function rejectUnsupported(node: Node, where: string) {
  for (const keyword of OPENAI_UNSUPPORTED) {
    if (node[keyword] !== undefined) {
      throw new Error(
        `Schema at \`${where}\` uses unsupported keyword \`${keyword}\` and cannot be represented in strict ` +
        'Structured Outputs.',
      );
    }
  }
  if (Array.isArray(node.items)) {
    throw new TypeError(
      `Schema at \`${where}\` uses tuple-form \`items\`, which cannot be represented in strict Structured Outputs.`,
    );
  }
  const type = node.type;
  const isArray = type === 'array' || (Array.isArray(type) && type.includes('array'));
  if (isArray && node.items === undefined) {
    throw new Error(
      `Schema at \`${where}\` declares an array without \`items\`, which cannot be represented in strict ` +
      'Structured Outputs.',
    );
  }
}

function strictNode(node: Node, path: string[]) {
  const where = path.join('/') || '<root>';
  rejectUnsupported(node, where);
  if (node.properties !== undefined) closeStrictObject(node, where);
  for (const [key, value] of Object.entries(node.properties ?? {})) {
    strictNode(value as Node, [...path, 'properties', key]);
  }
  if (node.items) strictNode(node.items, [...path, 'items']);
  for (const [index, branch] of (node.anyOf ?? []).entries()) strictNode(branch, [...path, 'anyOf', String(index)]);
  if (node.default === null) delete node.default;
}

function closeStrictObject(node: Node, where: string) {
  if (node.additionalProperties === undefined) node.additionalProperties = false;
  else if (node.additionalProperties !== false) {
    throw new Error(
      `Object schema at \`${where}\` must set \`additionalProperties: false\` to be compatible with strict ` +
      'Structured Outputs.',
    );
  }
  const required: string[] = node.required ?? [];
  for (const [key, value] of Object.entries(node.properties as Node)) {
    if (!nullable(value as Node) && !required.includes(key)) {
      throw new Error(
        `Schema field at \`${where}/properties/${key}\` uses \`.optional()\` without \`.nullable()\` which is not ` +
        'supported by the API. ' +
        'See: https://platform.openai.com/docs/guides/structured-outputs#all-fields-must-be-required',
      );
    }
  }
  node.required = Object.keys(node.properties);
}

/** a property accepts null: its type is `null` or lists it, or one `anyOf` branch is null */
function nullable(node: Node): boolean {
  if (node.type === 'null') return true;
  if (Array.isArray(node.type)) return node.type.includes('null');
  return Array.isArray(node.anyOf) && node.anyOf.some((branch: Node) => nullable(branch));
}
