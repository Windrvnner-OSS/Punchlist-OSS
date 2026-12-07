/**
 * Which workstream each item of a checklist being brought in belongs to (docs/decisions.md, workstreams). An item whose
 * subsection, else section, names a workstream exactly is placed there, and a wording the list holds already keeps the
 * workstream it has; neither is asked. The model is asked about the rest. An item it judged and could not place, or
 * placed off the list, goes to the catch-all "Other" when the list has it; an item no reply answered stays blank.
 */
import { key, type ListItem } from '../domain/checklist';
import { WORKSTREAMS } from '../domain/model';
import type { Result } from '../domain/result';
import { headingWorkstream, workstreamOf } from '../domain/workstreams';
import type { AiService } from '../ports';

/** the catch-all workstream for an item that fits none of the others */
const CATCH_ALL = 'Other';

export type WorkstreamReply = Awaited<ReturnType<NonNullable<AiService['matchWorkstreams']>>>;

/** What to do with a list's items: those that have a workstream already, and the places of those to ask about. */
export interface WorkstreamPlan { kept: Map<number, string>; ask: number[] }

type Held = Pick<ListItem, 'text' | 'section' | 'subsection' | 'was' | 'workstream'>;

const groupKey = ({ text, section, subsection }: Pick<ListItem, 'text' | 'section' | 'subsection'>) =>
  JSON.stringify([key(text), key(section ?? ''), key(subsection ?? '')]);

/**
 * An item reworded from a wording is found by that wording under its own headings; by the wording alone only when
 * one row was reworded from it and no current row has it (#1739).
 */
function addWasWorkstreams(current: Held[], byGroup: Map<string, string>, byText: Map<string, string | null>) {
  const wasText = new Map<string, string | null>();
  for (const item of current) {
    if (!item.workstream || !item.was) continue;
    const own = groupKey({ ...item, text: item.was });
    if (!byGroup.has(own)) byGroup.set(own, item.workstream);
    const text = key(item.was);
    wasText.set(text, wasText.has(text) ? null : item.workstream);
  }
  for (const [text, workstream] of wasText) if (!byText.has(text)) byText.set(text, workstream);
}

/**
 * The workstreams a list holds, found for an item by its wording under the same headings, else by its wording alone
 * when only one row has it. The wording an item was reworded from finds it only when no current wording is that.
 */
function earlierWorkstreams(current: Held[]) {
  const byGroup = new Map<string, string>();
  const byText = new Map<string, string | null>();
  for (const item of current) {
    if (item.workstream) byGroup.set(groupKey(item), item.workstream);
    // a wording held by two rows is not told apart by its text alone, whether or not both rows have a match
    byText.set(key(item.text), byText.has(key(item.text)) ? null : item.workstream ?? null);
  }
  addWasWorkstreams(current, byGroup, byText);
  return (item: ListItem) => byGroup.get(groupKey(item)) ?? byText.get(key(item.text)) ?? undefined;
}

export function planWorkstreams(items: ListItem[], current: Held[] = []): WorkstreamPlan {
  const earlier = earlierWorkstreams(current);
  const plan: WorkstreamPlan = { kept: new Map(), ask: [] };
  items.forEach((item, at) => {
    const known = headingWorkstream(item) || earlier(item);
    if (known) plan.kept.set(at, known);
    else plan.ask.push(at);
  });
  return plan;
}

/** The items to ask the model about, as it is shown them. */
export const askedItems = (items: ListItem[], plan: WorkstreamPlan) =>
  plan.ask.map((at) => ({ text: items[at].text, section: items[at].section, subsection: items[at].subsection }));

/** The places in `plan.ask` that a reply names, and those it missed. */
function repliedPlaces(reply: Result<{ matches: { at: number; workstream: string }[]; missed?: { at: number[] } }>) {
  if (!reply.ok) return null;
  return { named: new Map(reply.value.matches.map(({ at, workstream }) => [at, workstream])),
    missed: new Set(reply.value.missed?.at ?? []) };
}

/** The items with their workstreams; a model that was not asked, or a reply that missed an item, leaves it blank. */
export function withWorkstreams(
  items: ListItem[], plan: WorkstreamPlan, reply: WorkstreamReply | null, workstreams = WORKSTREAMS,
): ListItem[] {
  const placed = new Map<number, string>(plan.kept);
  const replied = reply && repliedPlaces(reply);
  const other = workstreamOf(CATCH_ALL, workstreams);
  plan.ask.forEach((at, asked) => {
    if (!replied || replied.missed.has(asked)) return;
    const name = replied.named.get(asked) ?? other;
    if (name) placed.set(at, name);
  });
  return items.map((item, at) => placed.has(at) ? { ...item, workstream: placed.get(at) } : item);
}
