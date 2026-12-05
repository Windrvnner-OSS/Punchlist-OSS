import { fail, invalid, ok, type Result } from '../domain/result';
import type { Parsed } from './argv';

/** What a typed name adds to the schema: the order its words fill properties, and the flag values it presets. */
export interface InputSpec {
  positionals?: readonly string[];
  flags?: Readonly<Record<string, string>>;
}

interface Property { type?: string }
interface ObjectSchema { properties?: Record<string, Property>; anyOf?: ObjectSchema[] }

/** The properties a schema takes, including those of each `anyOf` choice (the host validates which choice fits). */
function propertiesOf(schema: object): Record<string, Property> {
  const { properties, anyOf } = schema as ObjectSchema;
  return Object.assign({}, ...(anyOf ?? []).map(propertiesOf), properties);
}

const DEAL_SLOTS = ['deal', 'dealId'];
/** Read from a hidden prompt or a pipe, never typed as a flag where it would sit in the shell history (#1739). */
const SECRETS = ['key'];
const notFlag = (property: string) => DEAL_SLOTS.includes(property) || SECRETS.includes(property);

const kebab = (property: string) => property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** The flags the given entries' inputs take: their properties, kebab-cased, without the deal slot or a secret. */
export function allowedFlagNames(schemas: readonly object[]): Set<string> {
  const names = new Set<string>();
  for (const schema of schemas) {
    for (const property of Object.keys(propertiesOf(schema))) {
      if (!notFlag(property)) names.add(kebab(property));
    }
  }
  return names;
}

/** The names of the flags that take no value: every boolean property in the given schemas. */
export function booleanFlagNames(schemas: readonly object[]): Set<string> {
  const names = new Set<string>();
  for (const schema of schemas) {
    for (const [property, { type }] of Object.entries(propertiesOf(schema))) {
      if (type === 'boolean') names.add(kebab(property));
    }
  }
  return names;
}

/** A value written as JSON (`[]`, `{"id":"q1"}`) is that JSON; a JSON array supplies several values at once. */
function jsonValues(value: string): unknown[] {
  if (!/^\s*[[{]/.test(value)) return [value];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [value];
  }
}

function coerce(property: string, type: string | undefined, values: string[]): Result<unknown> {
  if (type === 'array') return ok(values.flatMap(jsonValues));
  if (type === 'object') return ok(jsonValues(values[values.length - 1])[0]);
  const value = values[values.length - 1];
  if (type === 'boolean') return ok(value !== 'false');
  if (type !== 'integer' && type !== 'number') return ok(value);
  const number = Number(value);
  const whole = type === 'number' || Number.isInteger(number);
  return value.trim() !== '' && Number.isFinite(number) && whole
    ? ok(number)
    : fail(invalid(`--${kebab(property)} needs a number, not "${value}"`));
}

/** Words fill the positional properties in order; an array property takes whatever lies between the scalars. */
function fillPositionals(
  words: string[], names: readonly string[], properties: Record<string, Property>,
): Result<Record<string, unknown>> {
  const arrayAt = names.findIndex((name) => properties[name]?.type === 'array');
  const before = arrayAt < 0 ? names.length : arrayAt;
  const after = arrayAt < 0 ? 0 : names.length - arrayAt - 1;
  const used = arrayAt < 0 ? before : before + after;
  if (words.length === 0) return ok({});
  if (words.length > used && arrayAt < 0) return fail(invalid(`Unexpected "${words[used]}"`));
  if (words.length < used) return fail(invalid(`Expected ${names.join(' ')}`));
  const value: Record<string, unknown> = {};
  names.forEach((name, at) => {
    if (at < before) value[name] = words[at];
    else if (at === arrayAt) value[name] = words.slice(before, words.length - after);
    else value[name] = words[words.length - (names.length - at)];
  });
  return ok(value);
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
  const coerced = coerce(property, properties[property].type, values);
  if (!coerced.ok) return coerced;
  value[property] = coerced.value;
  return ok(undefined);
}

/** Turn what was typed into the entry's input; the host validates the values against its own schema (#1739). */
export function buildInput(
  schema: object, parsed: Parsed, spec: InputSpec = {}, deal?: string,
): Result<Record<string, unknown>> {
  const properties = propertiesOf(schema);
  const positional = fillPositionals(parsed.words, spec.positionals ?? [], properties);
  if (!positional.ok) return positional;
  const value: Record<string, unknown> = { ...positional.value };
  const slot = DEAL_SLOTS.find((name) => name in properties);
  if (slot && deal !== undefined && !(slot in value)) value[slot] = deal;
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
  const status = parsed.flags.get('status')?.at(-1) ?? flags.status;
  if (status === undefined) return fail(invalid('Say the status: --status open, answered or closed'));
  const set = parsed.words.map((questionId) => JSON.stringify({ questionId, status }));
  const rest = new Map([...parsed.flags].filter(([flag]) => flag !== 'status'));
  const { status: _preset, ...others } = flags;
  return ok({ parsed: { ...parsed, words: [], flags: rest.set('set', set) }, flags: others });
}

export interface EntryChoice { name: string; inputSchema: object }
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
  for (const { name, inputSchema } of entries) {
    const spec = bulkStatusSpec(name, parsed, flags);
    const built = spec.ok
      ? buildInput(inputSchema, spec.value.parsed, { positionals: positionals[name], flags: spec.value.flags }, deal)
      : spec;
    if (!built.ok) {
      refusal = built;
      continue;
    }
    const required = (inputSchema as { required?: string[] }).required ?? [];
    const missing = required.filter((property) => !(property in built.value));
    if (missing.length === 0) return ok({ name, input: built.value });
    refusal = fail(invalid(`Missing ${missing.join(', ')}`));
  }
  return refusal;
}
