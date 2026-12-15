/**
 * The JSON Schema a model's reply is constrained to, and the two published transforms each provider's own client
 * applies to a schema before sending it. Both are copies of the providers' client code, reduced to the keywords the
 * app's schemas use (objects, arrays, strings, numbers, booleans, enums, null unions); a keyword outside that set
 * throws, as it does in the source, instead of being sent unchecked.
 *
 * - `closedSchema`: anthropics/anthropic-sdk-typescript src/lib/transform-json-schema.ts (Apache-2.0). Used for
 *   Anthropic, Bedrock and Vertex AI Claude (`output_config.format`).
 * - `strictOpenAiSchema`: openai/openai-node src/lib/transform.ts `ensureStrictJsonSchema` (Apache-2.0). Used for the
 *   OpenAI Responses and Chat Completions routes (`strict: true`).
 */
export type ReplySchema = Record<string, unknown>;
type Node = Record<string, any>;

/** string formats the Anthropic API accepts; any other `format` goes into the description */
const SUPPORTED_STRING_FORMATS = new Set([
  'date-time', 'time', 'date', 'duration', 'email', 'hostname', 'uri', 'ipv4', 'ipv6', 'uuid',
]);

const isPrimitive = (value: unknown) => value === null || typeof value !== 'object';

/** remove a key from an object and give its value, as the source's `pop` does */
function pop(node: Node, key: string): any {
  const value = node[key];
  delete node[key];
  return value;
}

/**
 * The Messages API field for a reply schema (Anthropic's structured-outputs page): `output_config.format`. The same
 * field is documented for Bedrock InvokeModel and Vertex AI rawPredict.
 */
export const anthropicFormat = (schema: ReplySchema) => ({
  output_config: { format: { type: 'json_schema' as const, schema: closedSchema(schema) } },
});

/** Anthropic SDK transform: the schema with every object closed and unsupported keywords moved into descriptions */
export function closedSchema(schema: ReplySchema): ReplySchema {
  return closeNode(JSON.parse(JSON.stringify(schema)) as Node);
}

function closeNode(node: Node): Node {
  const out: Node = {};
  const defs = pop(node, '$defs');
  if (defs !== undefined) {
    out.$defs = Object.fromEntries(Object.entries(defs).map(([name, def]) => [name, closeNode(def as Node)]));
  }
  const ref = pop(node, '$ref');
  if (ref !== undefined) return refNode(out, ref, node);
  const enumValues = node.enum;
  if (Array.isArray(enumValues) && enumValues.length > 0 && enumValues.every(isPrimitive)) out.enum = pop(node, 'enum');
  if (node.const !== undefined && isPrimitive(node.const)) out.const = pop(node, 'const');
  const hasLiterals = 'enum' in out || 'const' in out;
  const declared = pop(node, 'type');
  const type = hasLiterals ? undefined : declared;
  closeUnions(node, out, type, hasLiterals);
  const types = !Array.isArray(type) ? [type] : 'type' in out ? type : [];
  for (const key of ['description', 'title']) if (node[key] !== undefined) out[key] = pop(node, key);
  if (types.includes('object')) closeObject(node, out);
  if (types.includes('string')) keepFormat(node, out);
  if (types.includes('array')) closeArray(node, out, type);
  return describeLeftovers(node, out);
}

function refNode(out: Node, ref: string, node: Node): Node {
  out.$ref = ref;
  if (node.description !== undefined) out.description = node.description;
  return out;
}

/** `anyOf` / `oneOf` (sent as `anyOf`) / `allOf`, or the plain type when there is none */
function closeUnions(node: Node, out: Node, type: unknown, hasLiterals: boolean) {
  const anyOf = pop(node, 'anyOf');
  const oneOf = pop(node, 'oneOf');
  const allOf = pop(node, 'allOf');
  pop(node, '$schema');
  if (Array.isArray(anyOf)) out.anyOf = anyOf.map((variant) => closeNode(variant as Node));
  else if (Array.isArray(oneOf)) out.anyOf = oneOf.map((variant) => closeNode(variant as Node));
  else if (Array.isArray(allOf)) out.allOf = allOf.map((entry) => closeNode(entry as Node));
  else if (!hasLiterals) {
    if (type === undefined) {
      throw new Error('JSON schema must have a type defined if anyOf/oneOf/allOf/enum/const are not used');
    }
    out.type = type;
  }
}

function closeObject(node: Node, out: Node) {
  const properties = pop(node, 'properties') || {};
  out.properties = Object.fromEntries(
    Object.entries(properties).map(([key, value]) => [key, closeNode(value as Node)]),
  );
  pop(node, 'additionalProperties');
  out.additionalProperties = false;
  const required = pop(node, 'required');
  if (required !== undefined) out.required = required;
}

function keepFormat(node: Node, out: Node) {
  const format = pop(node, 'format');
  if (format !== undefined && SUPPORTED_STRING_FORMATS.has(format)) out.format = format;
  else if (format !== undefined) node.format = format;
}

/** a list's items are described; `minItems` is kept only for the two values the API accepts (0 and 1) */
function closeArray(node: Node, out: Node, type: unknown) {
  const items = Array.isArray(type) ? undefined : pop(node, 'items');
  if (items !== undefined) out.items = closeNode(items as Node);
  const minItems = pop(node, 'minItems');
  if (minItems === 0 || minItems === 1) out.minItems = minItems;
  else if (minItems !== undefined) node.minItems = minItems;
}

/** what the API does not take is told to the model in the description, as the source does */
function describeLeftovers(node: Node, out: Node): Node {
  const left = Object.entries(node);
  if (left.length === 0) return out;
  const known = out.description ? `${out.description}\n\n` : '';
  out.description = `${known}{${left.map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(', ')}}`;
  return out;
}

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

function strictNode(node: Node, path: string[]) {
  const where = path.join('/') || '<root>';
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
