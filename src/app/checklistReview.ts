import type { Store } from './store';
import {
  firmOf, LAYER_NAMES, findList, key, listId, type FirmList, type Layer, type ListRecord,
} from '../domain/checklist';
import { sameContent } from '../domain/versions';
import type { Review } from './checklistImport';
import { usableFirm, type ListReviewRevisions } from './commands/checklist';
import { versionsWord, type State } from './state';

/** 'The general list', or 'The Solar list' */
const theList = (layer: Layer, name: string) => (layer === 'broad' ? 'The general list' : `The ${name} list`);

/** Which list the import brings in or replaces, as the person has chosen it so far. */
export interface ListTarget {
  id: string;
  layer: Layer;
  name: string;
  /** the general list needs no name; the others do, as deals will pick it */
  named: boolean;
  /** the list of that name the firm has now, if any */
  replaces: ListRecord | undefined;
  revision: number | null;
  /** the list in two versions, when it is: it waits for a choice before it can be brought in */
  split: State['conflicts'][string] | undefined;
  splitSays: string;
  /** the general list's items, which another list's items are checked against for duplicates */
  generalTexts: string[];
  generalRevision: number;
}

export function listTarget(state: State, firm: FirmList<ListRecord>, layer: Layer, name: string): ListTarget {
  const named = layer === 'broad' || !!key(name);
  const replaces = findList(firm, layer, name);
  const id = replaces?.id ?? listId(layer, name);
  // a list in two versions waits for a choice: said here, before its review is made, so no review is thrown away
  const split = named ? state.conflicts[id] : undefined;
  const versions = split ? versionsWord(split.versions.length).toLowerCase() : '';
  const splitSays = split ? `${theList(layer, replaces?.name ?? name)} has ${versions}` : '';
  const generalId = listId('broad', '');
  const general = state.firmList[generalId];
  const usable = state.conflicts[generalId] ? findList(usableFirm(state), 'broad', '') : general;
  const generalTexts = layer === 'broad' ? [] : (usable?.items ?? []).map((item) => item.text);
  return {
    id, layer, name, named, replaces, split, splitSays, generalTexts,
    revision: state.firmList[id]?.rev ?? null, generalRevision: general?.rev ?? 0,
  };
}

/** Capture the revisions once the destination and the exact checked General matches have been verified (#41, #56). */
function reviewedListRevisions(
  review: Review, target: ListTarget, remove: Set<number>,
): ListReviewRevisions | null {
  if (review.destination !== target.id || !sameContent(review.destinationItems, target.replaces?.items ?? null)) {
    return null;
  }
  const destination = target.revision;
  if (!remove.size) return { destination };
  const checked = review.pairs.filter(({ a, inAgainst }) => inAgainst && remove.has(a));
  if (!checked.length) return { destination };
  const general = new Set(target.generalTexts);
  if (checked.some(({ b }) => !general.has(review.generalTexts[b]))) return null;
  return { destination, general: target.generalRevision };
}

/** Why a list cannot be brought in yet, shared by the preview and the review action (#1657). */
export function checklistDestinationRefusal(target: ListTarget) {
  if (!target.named) return `Name the ${LAYER_NAMES[target.layer].one.toLowerCase()}, as deals will pick it`;
  if (target.split) return `${target.splitSays}. Choose one first`;
}

/** The list an import lands in, found the same way for every caller (#1657). */
export function checklistDestination(store: Store, input: { layer: Layer; name?: string }) {
  const state = store.get();
  return listTarget(state, firmOf(state.firmList), input.layer, input.name ?? '');
}

/** The destination as the review action returns it for the apply (#1657). */
export function checklistReviewTarget(target: ListTarget) {
  return { id: target.id, replaces: target.replaces?.items.length ?? null };
}

/** The revisions a headless apply is checked against (#1657). */
export function checklistReviewRevisions(review: Review, target: ListTarget) {
  const againstGeneral = new Set(review.pairs.filter(({ inAgainst }) => inAgainst).map(({ a }) => a));
  return reviewedListRevisions(review, target, againstGeneral)!;
}
