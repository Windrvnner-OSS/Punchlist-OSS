/**
 * Which workstream each item of a checklist being brought in belongs to (docs/decisions.md, workstreams). A wording the
 * list holds already keeps the workstream it has, and an item whose subsection, else section, names a workstream is
 * placed by that heading when it is used (domain/workstreams), so neither is asked. The model is asked about the rest;
 * an item it leaves unplaced, or places off the list, goes to the catch-all "Other" when the list has it.
 */
import { key, type ListItem } from '../domain/checklist';
import { WORKSTREAMS } from '../domain/model';
import type { Result } from '../domain/result';
import { headingWorkstream, workstreamOf } from '../domain/workstreams';

/** the catch-all workstream for an item that fits none of the others */
const CATCH_ALL = 'Other';

export type WorkstreamReply = Result<{ at: number; workstream: string }[]>;

/** What to do with a list's items: those that keep a workstream, and the places of those to ask the model about. */
export interface WorkstreamPlan { kept: Map<number, string>; ask: number[] }

/** The workstream a current list item holds, by its wording or the file's own wording it was reworded from. */
function earlierWorkstreams(current: ListItem[]): Map<string, string> {
  const held = new Map<string, string>();
  for (const item of current) {
    if (!item.workstream) continue;
    held.set(key(item.text), item.workstream);
    if (item.was) held.set(key(item.was), item.workstream);
  }
  return held;
}

export function planWorkstreams(items: ListItem[], current: ListItem[] = []): WorkstreamPlan {
  const earlier = earlierWorkstreams(current);
  const plan: WorkstreamPlan = { kept: new Map(), ask: [] };
  items.forEach((item, at) => {
    const held = earlier.get(key(item.text));
    if (held) plan.kept.set(at, held);
    else if (!headingWorkstream(item)) plan.ask.push(at);
  });
  return plan;
}

/** The items to ask the model about, as it is shown them. */
export const askedItems = (items: ListItem[], plan: WorkstreamPlan) =>
  plan.ask.map((at) => ({ text: items[at].text, section: items[at].section, subsection: items[at].subsection }));

/** The items with the workstreams kept and the ones the model matched; a model that was not asked changes nothing. */
export function withWorkstreams(
  items: ListItem[], plan: WorkstreamPlan, reply: WorkstreamReply | null, workstreams = WORKSTREAMS,
): ListItem[] {
  const matched = new Map<number, string>(plan.kept);
  if (reply?.ok) {
    const answers = new Map(reply.value.map(({ at, workstream }) => [plan.ask[at], workstream]));
    const other = workstreamOf(CATCH_ALL, workstreams);
    for (const at of plan.ask) {
      const name = answers.get(at) ?? other;
      if (name) matched.set(at, name);
    }
  }
  return items.map((item, at) => matched.has(at) ? { ...item, workstream: matched.get(at) } : item);
}
