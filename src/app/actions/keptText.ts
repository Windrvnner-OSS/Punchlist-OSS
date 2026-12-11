/**
 * Text a person started and has not sent (a response, a finding, a note, a new deal's details), kept on this PC under a
 * target the caller names, so a closed terminal or a refused write does not lose it. Replacing or discarding a target
 * hands the earlier text back, so nothing is dropped silently (#1739).
 */
import { z } from 'zod';
import { fail, notFound, ok } from '../../domain/result';
import { defineAction } from '../action';
import { editLocal } from '../localSettings';
import type { State } from '../state';
import type { Store } from '../store';

const KEPT_TEXT = 'kept-text';

type Kept = { text: string; savedAt?: string; record?: string; base?: number };
type KeptMap = Record<string, unknown>;

const keptOf = (value: unknown): Kept | undefined =>
  typeof (value as Partial<Kept> | null)?.text === 'string' ? value as Kept : undefined;

/**
 * What this PC holds, every entry as stored: one this app does not recognise is carried through every write untouched,
 * and a lookup never reaches an inherited property such as `constructor`.
 */
function keptMap(stored: unknown): KeptMap {
  const map = Object.create(null) as KeptMap;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return map;
  const source = stored as KeptMap;
  for (const key of Object.keys(source)) map[key] = source[key];
  return map;
}

/** #1739: A replacement or discard must hand back readable text or retain the unreadable bytes. */
function editableMap(stored: unknown, key: string, retain?: (cause: Error) => void): KeptMap {
  const map = keptMap(stored);
  const malformed = stored != null && (typeof stored !== 'object' || Array.isArray(stored));
  const problem = malformed ? 'The saved kept-text map is unreadable'
    : Object.hasOwn(map, key) && !keptOf(map[key]) ? `The saved text for ${key} is unreadable` : undefined;
  if (problem) {
    const error = new Error(problem);
    if (!retain) throw error;
    retain(error);
    delete map[key];
  }
  return map;
}

/** The revision of a record this host has loaded, or null when it is not loaded (or is gone). */
function revisionOf(state: State, id: string): number | null {
  const tables = [state.questions, state.findings, state.deals, state.items];
  const held = tables.find((records) => Object.hasOwn(records, id));
  return held ? (held[id] as { rev: number }).rev : null;
}

const target = z.string().min(1).describe('The name of what the text is for, such as question:<id>:response');

export const KeepText = defineAction({
  name: 'KeepText',
  description: 'Keep unsent text on this PC under a target.',
  confirms: false,
  input: z.strictObject({
    target,
    text: z.string().min(1).describe('The text to keep, exactly as typed'),
    record: z.string().min(1).optional().describe('The id of the record the text is an edit of'),
    base: z.number().int().nonnegative().optional().describe('The revision of that record when the text was started'),
  }),
  async run(store, { target: key, text, record, base }) {
    let replaced: string | null = null;
    const saved = editLocal(store.services.local, KEPT_TEXT, (stored, retain) => {
      const map = editableMap(stored, key, retain);
      replaced = keptOf(map[key])?.text ?? null;
      const kept: Kept = { text, savedAt: store.services.clock.now() };
      if (record) kept.record = record;
      if (base !== undefined) kept.base = base;
      map[key] = kept;
      return map;
    });
    return saved.ok ? ok({ target: key, replaced }) : saved;
  },
});

function rowOf(store: Store, key: string, kept: Kept) {
  const rev = kept.record ? revisionOf(store.get(), kept.record) : null;
  const changedSince = rev !== null && kept.base !== undefined ? rev !== kept.base : null;
  return { target: key, ...kept, rev, changedSince };
}

export const ReadKeptText = defineAction({
  name: 'ReadKeptText',
  description: 'Read the unsent text kept on this PC: every target in full, or one.',
  confirms: false,
  input: z.strictObject({ target: target.optional() }),
  async run(store, { target: key }) {
    const map = keptMap(store.services.local.read(KEPT_TEXT));
    const shown = Object.keys(map).sort().flatMap((name) => {
      const kept = keptOf(map[name]);
      return kept ? [rowOf(store, name, kept)] : [];
    });
    if (key === undefined) return ok({ texts: shown });
    const one = shown.filter((row) => row.target === key);
    return one.length ? ok({ texts: one }) : fail(notFound('No text is kept for', key));
  },
});

export const DiscardKeptText = defineAction({
  name: 'DiscardKeptText',
  description: 'Discard the unsent text kept for a target, returning it.',
  confirms: false,
  input: z.strictObject({ target }),
  async run(store, { target: key }) {
    let discarded: string | undefined;
    const saved = editLocal(store.services.local, KEPT_TEXT, (stored, retain) => {
      const map = editableMap(stored, key, retain);
      discarded = keptOf(map[key])?.text;
      delete map[key];
      return map;
    });
    if (!saved.ok) return saved;
    return discarded === undefined ? fail(notFound('No text is kept for', key)) : ok({ target: key, text: discarded });
  },
});
