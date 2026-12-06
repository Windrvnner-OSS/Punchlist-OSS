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

type Kept = { text: string; savedAt: string; record?: string; base?: number };
type KeptMap = Record<string, Kept>;

const isKept = (value: unknown): value is Kept => {
  const kept = value as Partial<Kept> | null;
  return typeof kept?.text === 'string' && typeof kept.savedAt === 'string';
};

/** What this PC holds: any entry that is not of the kept shape is left out, so one bad entry costs only itself. */
function keptMap(stored: unknown): KeptMap {
  const entries = stored && typeof stored === 'object' && !Array.isArray(stored) ? Object.entries(stored) : [];
  return Object.fromEntries(entries.filter(([, value]) => isKept(value)));
}

/** The revision of a record this host has loaded, or null when it is not loaded (or is gone). */
function revisionOf(state: State, id: string): number | null {
  const held = state.questions[id] ?? state.findings[id] ?? state.deals[id] ?? state.items[id];
  return held ? held.rev : null;
}

const target = z.string().min(1).describe('The name of what the text is for, such as question:<id>:response');

export const KeepText = defineAction({
  name: 'KeepText',
  description: 'Keep unsent text on this PC under a target. '
    + 'Example: { "target": "question:q_1:response", "text": "…" }',
  confirms: false,
  input: z.strictObject({
    target,
    text: z.string().min(1).describe('The text to keep, exactly as typed'),
    record: z.string().min(1).optional().describe('The id of the record the text is an edit of'),
    base: z.number().int().nonnegative().optional().describe('The revision of that record when the text was started'),
  }),
  async run(store, { target: key, text, record, base }) {
    let replaced: string | null = null;
    const saved = editLocal(store.services.local, KEPT_TEXT, (stored) => {
      const map = keptMap(stored);
      replaced = map[key]?.text ?? null;
      const kept: Kept = { text, savedAt: store.services.clock.now() };
      if (record) kept.record = record;
      if (base !== undefined) kept.base = base;
      return { ...map, [key]: kept };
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
  description: 'Read the unsent text kept on this PC: every target in full, or one. Example: {}',
  confirms: false,
  input: z.strictObject({ target: target.optional() }),
  async run(store, { target: key }) {
    const map = keptMap(store.services.local.read(KEPT_TEXT));
    if (key !== undefined) {
      return map[key] ? ok({ texts: [rowOf(store, key, map[key])] }) : fail(notFound('No text is kept for', key));
    }
    const keys = Object.keys(map).sort();
    return ok({ texts: keys.map((name) => rowOf(store, name, map[name])) });
  },
});

export const DiscardKeptText = defineAction({
  name: 'DiscardKeptText',
  description: 'Discard the unsent text kept for a target, returning it. Example: { "target": "deal:new" }',
  confirms: false,
  input: z.strictObject({ target }),
  async run(store, { target: key }) {
    let discarded: string | undefined;
    const saved = editLocal(store.services.local, KEPT_TEXT, (stored) => {
      const { [key]: gone, ...rest } = keptMap(stored);
      discarded = gone?.text;
      return rest;
    });
    if (!saved.ok) return saved;
    return discarded === undefined ? fail(notFound('No text is kept for', key)) : ok({ target: key, text: discarded });
  },
});
