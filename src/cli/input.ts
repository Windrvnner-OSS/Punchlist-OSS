import { expected } from '../domain/errors';
import { fail, invalid, ok, type Result } from '../domain/result';
import { findingEditCliSchema } from './editFinding';
import type { Parsed } from './argv';

/** What a typed name adds to the schema: the order its words fill properties, and the flag values it presets. */
export interface InputSpec {
  positionals?: readonly string[];
  flags?: Readonly<Record<string, string>>;
}

export interface Property {
  type?: string;
  description?: string;
  anyOf?: Property[];
  oneOf?: Property[];
  items?: Property;
  properties?: Record<string, Property>;
  additionalProperties?: Property | boolean;
  required?: string[];
  enum?: unknown[];
  const?: unknown;
}

/** A property's type: its own, or the one every union choice shares (the host validates which choice fits). */
export function typeOfProperty({ type, anyOf, oneOf }: Property): string | undefined {
  if (type) return type;
  const types = new Set((anyOf ?? oneOf ?? []).map(typeOfProperty));
  return types.size === 1 ? [...types][0] : undefined;
}

/** The properties a schema takes, including those of each `anyOf` choice (the host validates which choice fits). */
export function propertiesOf(schema: object): Record<string, Property> {
  const { properties, anyOf } = schema as Property;
  return Object.assign({}, ...(anyOf ?? []).map(propertiesOf), properties);
}

/** A union only requires properties that every alternative requires. */
export function requiredProperties(schema: object): string[] {
  const { required = [], anyOf } = schema as Property;
  const choices = (anyOf ?? []).map(requiredProperties);
  const common = choices[0]?.filter((name) => choices.every((choice) => choice.includes(name))) ?? [];
  return [...new Set([...required, ...common])];
}

export const DEAL_SLOTS = ['deal', 'dealId'];
/** Whether the schema insists on a deal: its deal slot is required, in every `anyOf` choice when there are some. */
export function dealRequired(schema: object): boolean {
  const { required = [], anyOf } = schema as { required?: string[]; anyOf?: object[] };
  if (DEAL_SLOTS.some((slot) => required.includes(slot))) return true;
  return anyOf !== undefined && anyOf.length > 0 && anyOf.every(dealRequired);
}

/** Read from a hidden prompt or a pipe, never typed as a flag where it would sit in the shell history (#1739). */
const SECRETS = ['key', 'callback'];
/** A secret's flag only says one is coming and takes no value; the secret itself comes from the prompt (#1739). */
const SECRET_SWITCHES = ['callback'];
export const isSecretSwitch = (property: string) => SECRET_SWITCHES.includes(property);
const notFlag = (property: string) => DEAL_SLOTS.includes(property) || SECRETS.includes(property);

export const kebab = (property: string) => property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** The flags the given entries' inputs take: their properties, kebab-cased, without the deal slot or a secret. */
export function allowedFlagNames(schemas: readonly object[]): Set<string> {
  const names = new Set<string>();
  for (const schema of schemas) {
    for (const property of Object.keys(propertiesOf(schema))) {
      if (!notFlag(property) || SECRET_SWITCHES.includes(property)) names.add(kebab(property));
    }
  }
  return names;
}

/** The names of the flags that take no value: every boolean property in the given schemas. */
export function booleanFlagNames(schemas: readonly object[]): Set<string> {
  const names = new Set<string>();
  for (const schema of schemas) {
    for (const [property, schemaOfProperty] of Object.entries(propertiesOf(schema))) {
      if (typeOfProperty(schemaOfProperty) === 'boolean' || SECRET_SWITCHES.includes(property)) {
        names.add(kebab(property));
      }
    }
  }
  return names;
}

/** Only a value written as a JSON container is interpreted as JSON. */
function jsonContainer(value: string): unknown {
  if (!/^\s*[[{]/.test(value)) return value;
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    // text that only looks like JSON is a plain value; any other error is not
    expected(error, SyntaxError);
    return value;
  }
}

/** A JSON array supplies several values at once. */
function jsonValues(value: string): unknown[] {
  const parsed = jsonContainer(value);
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** A number typed as text, refused when it is not one (or not whole for an integer). */
function toNumber(label: string, type: string, value: unknown): Result<number> {
  const number = typeof value === 'number' ? value : Number(value);
  // An integer typed as text is digits only, so a long decimal is refused rather than rounded onto another number.
  const digits = typeof value === 'number' || /^\s*[+-]?\d+\s*$/.test(String(value));
  const whole = type === 'number' || (Number.isInteger(number) && digits);
  return String(value).trim() !== '' && Number.isFinite(number) && whole
    ? ok(number)
    : fail(invalid(`--${label} needs a number, not "${String(value)}"`));
}

/** A number list: typed text is each number as text; JSON must hold real numbers (`["1"]` is not one). */
function coerceArray(property: string, items: Property | undefined, values: string[]): Result<unknown> {
  const type = items && typeOfProperty(items);
  if (type !== 'integer' && type !== 'number') return ok(values.flatMap(jsonValues));
  const numbers: number[] = [];
  for (const text of values) {
    const read = jsonValues(text);
    const isJson = read.length !== 1 || read[0] !== text;
    for (const value of read) {
      if (isJson && typeof value !== 'number') return fail(invalid(`--${kebab(property)} needs numbers`));
      const number = toNumber(kebab(property), type, value);
      if (!number.ok) return number;
      numbers.push(number.value);
    }
  }
  return ok(numbers);
}

function coerce(property: string, schema: Property, values: string[]): Result<unknown> {
  const type = typeOfProperty(schema);
  if (type === 'array') return coerceArray(property, schema.items, values);
  const value = values[values.length - 1];
  if (type === 'object') {
    const parsed = jsonContainer(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? ok(parsed)
      : fail(invalid(`--${kebab(property)} needs a JSON object`));
  }
  if (type === 'boolean') return ok(value !== 'false');
  if (type !== 'integer' && type !== 'number') return ok(value);
  return toNumber(kebab(property), type, value);
}

/** Words fill the positional properties in order; an array property takes whatever lies between the scalars. */
function fillPositionals(
  words: string[], names: readonly string[], properties: Record<string, Property>,
): Result<Record<string, unknown>> {
  const arrayAt = names.findIndex((name) => typeOfProperty(properties[name] ?? {}) === 'array');
  const before = arrayAt < 0 ? names.length : arrayAt;
  const after = arrayAt < 0 ? 0 : names.length - arrayAt - 1;
  const used = arrayAt < 0 ? before : before + after;
  if (words.length === 0) return ok({});
  if (words.length > used && arrayAt < 0) return fail(invalid(`Unexpected "${words[used]}"`));
  // fewer words fill the first properties; flags may supply the rest, and a required one left out is reported later
  if (words.length < used && arrayAt < 0) return ok(Object.fromEntries(words.map((word, at) => [names[at], word])));
  if (words.length < used) return fail(invalid(`Expected ${names.join(' ')}`));
  const value: Record<string, unknown> = {};
  names.forEach((name, at) => {
    if (at < before) value[name] = words[at];
    else if (at === arrayAt) value[name] = words.slice(before, words.length - after);
    else value[name] = words[words.length - (names.length - at)];
  });
  return ok(value);
}

/** #2308: Detect a named input that the positional words already supply. */
export function duplicatePositionalFlag(
  schema: object, parsed: Parsed, positionals: readonly string[],
): string | undefined {
  const words = fillPositionals(parsed.words, positionals, propertiesOf(schema));
  if (!words.ok) return undefined;
  return Object.keys(words.value).map(kebab).find((name) => parsed.flags.has(name) || parsed.booleans.has(name));
}

function setFlag(
  value: Record<string, unknown>, properties: Record<string, Property>, flag: string, values: string[],
): Result<void> {
  const property = Object.keys(properties).find((name) => kebab(name) === flag && !notFlag(name));
  if (property && property in value) return fail(invalid(`--${flag} is already given by the typed words`));
  if (!property) {
    const own = Object.keys(properties).filter((name) => !notFlag(name));
    const valid = own.map((name) => `--${kebab(name)}`);
    return fail(invalid(`Unknown flag --${flag}. Flags here: ${valid.join(', ') || 'none'}`));
  }
  const coerced = coerce(property, properties[property], values);
  if (!coerced.ok) return coerced;
  value[property] = coerced.value;
  return ok(undefined);
}

/** Numeric positional properties use the same conversion as numeric flags. */
function coercePositionalNumbers(
  value: Record<string, unknown>, properties: Record<string, Property>,
): Result<void> {
  for (const [name, word] of Object.entries(value)) {
    const type = typeOfProperty(properties[name] ?? {});
    if (type !== 'integer' && type !== 'number') continue;
    const parsed = toNumber(kebab(name), type, word);
    if (!parsed.ok) return parsed;
    value[name] = parsed.value;
  }
  return ok(undefined);
}

/** Turn what was typed into the entry's input; the host validates the values against its own schema (#1739). */
export function buildInput(
  schema: object, parsed: Parsed, spec: InputSpec = {}, deal?: string,
): Result<Record<string, unknown>> {
  const properties = propertiesOf(schema);
  const filled = fillPositionals(parsed.words, spec.positionals ?? [], properties);
  if (!filled.ok) return filled;
  const value = filled.value;
  const slot = DEAL_SLOTS.find((name) => name in properties);
  if (slot && deal !== undefined && !(slot in value)) value[slot] = deal;
  const numbers = coercePositionalNumbers(value, properties);
  if (!numbers.ok) return numbers;
  const flags = new Map<string, string[]>(Object.entries(spec.flags ?? {}).map(([name, v]) => [name, [v]]));
  for (const [name, values] of parsed.flags) flags.set(name, values);
  for (const name of parsed.booleans) flags.set(name, ['true']);
  for (const [flag, values] of flags) {
    const set = setFlag(value, properties, flag, values);
    if (!set.ok) return set;
  }
  return ok(value);
}

/**
 * Decision (#1739): `close questions <id> <id>` is one bulk request, each id with the `--status` typed or preset.
 * The words become the `set` list, so a person never writes the JSON objects by hand.
 */
function bulkStatusSpec(
  name: string, parsed: Parsed, flags: Readonly<Record<string, string>>,
): Result<{ parsed: Parsed; flags: Readonly<Record<string, string>> }> {
  if (name !== 'SetQuestionsStatus' || parsed.words.length === 0) return ok({ parsed, flags });
  if (parsed.flags.has('set')) return fail(invalid('--set is already given by the typed ids: use one or the other'));
  const status = parsed.flags.get('status')?.at(-1) ?? flags.status;
  if (status === undefined) return fail(invalid('Say the status: --status open, answered or closed'));
  const set = parsed.words.map((questionId) => JSON.stringify({ questionId, status }));
  const rest = new Map([...parsed.flags].filter(([flag]) => flag !== 'status'));
  const { status: _preset, ...others } = flags;
  return ok({ parsed: { ...parsed, words: [], flags: rest.set('set', set) }, flags: others });
}

/**
 * Decision (#1739): a spelling that presets an array property (`enable items` is `--on`) takes the typed words as that
 * property's values, so `enable items <id> <id>` turns those items on.
 */
function arrayPresetSpec(
  names: string[], parsed: Parsed, flags: Preset,
): { parsed: Parsed; flags: Readonly<Record<string, string>> } {
  if (names.length === 0) return { parsed, flags };
  const rest = Object.fromEntries(Object.entries(flags).filter(([flag]) => !names.includes(flag)));
  const flagged = new Map(parsed.flags);
  for (const name of names) flagged.set(name, [...(flagged.get(name) ?? []), ...parsed.words]);
  return { parsed: { ...parsed, words: [], flags: flagged }, flags: rest };
}

type Preset = Readonly<Record<string, string>>;

function arrayPresets(schema: object, flags: Preset) {
  const names = Object.keys(flags);
  if (!names.length) return [];
  const properties = propertiesOf(schema);
  return names.filter((flag) => typeOfProperty(properties[flag] ?? {}) === 'array');
}

/** A scalar preset supplies a value. An array preset names the slot for the typed words (#2270). */
export function spellingInput(name: string, schema: object, preset: Preset) {
  const input = findingEditCliSchema(name, schema) as Property;
  const words = arrayPresets(input, preset);
  const supplied = Object.keys(preset).filter((flag) => !words.includes(flag));
  const required = input.required?.filter((field) => !supplied.includes(kebab(field)));
  const inputSchema = supplied.length ? { ...input, required } : input;
  return { name, inputSchema, words, supplied };
}

interface EntryChoice { name: string; inputSchema: object }
type PositionalsByEntry = Readonly<Record<string, readonly string[]>>;

/**
 * One typed name can stand for a list and a read of one, or a preview and an apply. The first entry whose input the
 * typed words fill completely is the one to call, so `questions` lists and `questions 12` reads one (#1739).
 */
export function chooseRequest(
  entries: readonly EntryChoice[], parsed: Parsed, positionals: PositionalsByEntry,
  flags: Readonly<Record<string, string>>, deal?: string,
): Result<{ name: string; input: Record<string, unknown> }> {
  let refusal: Result<never> = fail(invalid('Nothing to run'));
  for (const entry of entries) {
    const { name, inputSchema, words } = spellingInput(entry.name, entry.inputSchema, flags);
    const preset = arrayPresetSpec(words, parsed, flags);
    const spec = bulkStatusSpec(name, preset.parsed, preset.flags);
    const built = spec.ok
      ? buildInput(inputSchema, spec.value.parsed, { positionals: positionals[name], flags: spec.value.flags }, deal)
      : spec;
    if (!built.ok) {
      refusal = built;
      continue;
    }
    const required = inputSchema.required ?? [];
    const missing = required.filter((property) => !(property in built.value));
    if (missing.length === 0) return ok({ name, input: built.value });
    const allowed = allowedFlagNames([inputSchema]);
    const labels = missing.map((name) => allowed.has(kebab(name)) ? `--${kebab(name)}` : name);
    refusal = fail(invalid(`Missing ${labels.join(', ')}`));
  }
  return refusal;
}

export function fileConflict(typedFile: string | undefined, typedPath: string | undefined): string | undefined {
  const differs = typedFile !== undefined && typedPath !== undefined && typedFile !== typedPath;
  return differs ? '--file and --path name different files: give one' : undefined;
}

/** `--file` also names the `path` input of entries that require one, so the request is complete before staging. */
export function withFilePath(args: Parsed, file: string | undefined, schemas: readonly object[]): Parsed {
  const takesPath = schemas.every((schema) => 'path' in propertiesOf(schema));
  if (file === undefined || !takesPath || args.flags.has('path')) return args;
  return { ...args, flags: new Map([...args.flags, ['path', [file]]]) };
}
