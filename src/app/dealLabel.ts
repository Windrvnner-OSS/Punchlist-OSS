import { bareDealName } from './commands/deals';
import { nameCanon, namesMatch } from '../domain/names';
import { dealTwinLabels, type State } from './state';

export interface TwinFocus { start: number; end: number }

/** The label text that the focus offsets refer to. */
export function normalizeTwinLabel(label: string) {
  return label.replace(/\s+/g, ' ');
}

// #492: reserve the difference from the closest label that shares a long beginning.
// Keep the word before it for context ("Fund IV"), dropping shared legal-form words first.
export function distinguishingWords(label: string, others: string[]): TwinFocus | undefined {
  label = normalizeTwinLabel(label);
  const words = [...label.matchAll(/\S+/g)];
  const keys = words.map(([word]) => word.toLocaleLowerCase('en-US'));
  let bestPrefix = 0;
  let bestSuffix = 0;
  for (const other of others) {
    if (other === label) continue;
    const parts = other.toLocaleLowerCase('en-US').match(/\S+/g) ?? [];
    const end = Math.min(parts.length, keys.length);
    let prefix = 0;
    while (prefix < end && keys[prefix] === parts[prefix]) prefix++;
    if (prefix < 2 || prefix < bestPrefix) continue;
    let suffix = 0;
    while (suffix < end - prefix && keys.at(-suffix - 1) === parts.at(-suffix - 1)) suffix++;
    if (prefix === bestPrefix && suffix <= bestSuffix) continue;
    bestPrefix = prefix;
    bestSuffix = suffix;
  }
  if (!bestPrefix) return;
  const start = words[bestPrefix - 1].index;
  const end = bestSuffix ? words[words.length - bestSuffix].index : label.length;
  return { start, end: start + label.slice(start, end).trimEnd().length };
}

export type FolderDealPlace = { dealId: string; folder: string };

export const folderDealIds = (folders: FolderDealPlace[]) => [...new Set(folders.map(({ dealId }) => dealId))];

/** Choose a distinct label for each deal shown anywhere in Locate (#628). */
export function folderDealLabels(state: Pick<State, 'deals'>, folders: FolderDealPlace[]) {
  const twinOf = dealTwinLabels(Object.values(state.deals));
  const names = folderDealIds(folders).map((id) => {
    const deal = state.deals[id];
    const name = deal?.name ?? id;
    const short = bareDealName(name);
    const twin = deal && twinOf(deal);
    const full = twin ? `${name} (${twin})` : name;
    return { id, full, short };
  });
  const spellings = names.flatMap(({ short, full }) => [short, full]);
  const keyOf = nameCanon(spellings);
  const firstNumberedKey = nameCanon(spellings.map((label) => numberedLabel(label, 2)));
  const counts = new Map<string, number>();
  for (const { short } of names) {
    const key = keyOf(short);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const fullKeys = new Set(names.map(({ full }) => keyOf(full)));
  const uniqueLabel = uniqueFolderDealLabel(keyOf, firstNumberedKey, fullKeys);
  return new Map(names.map(({ id, full, short }) => {
    const key = keyOf(short);
    const canShorten = counts.get(key) === 1 && (key === keyOf(full) || !fullKeys.has(key));
    return [id, uniqueLabel(canShorten ? short : full)];
  }));
}

const numberedLabel = (label: string, number: number) => `${label} (${number})`;

/** Even a counterparty and date can be shared, or be part of another deal's name. */
function uniqueFolderDealLabel(
  keyOf: (label: string) => string, firstNumberedKey: (label: string) => string, fullKeys: Set<string>,
) {
  const used = new Set<string>();
  const numbered: string[] = [];
  const nextNumber = new Map<string, number>();
  return (label: string) => {
    const key = keyOf(label);
    if (!used.has(key) && !numbered.some((other) => namesMatch(label, other))) {
      used.add(key);
      return label;
    }
    // Include the suffix when grouping numbered spellings: spaces before it now count as inner spaces.
    const numberKey = firstNumberedKey(numberedLabel(label, 2));
    let number = nextNumber.get(numberKey) ?? 2;
    let candidate = numberedLabel(label, number);
    const reserved = [...fullKeys, ...used, ...numbered];
    while (reserved.some((other) => namesMatch(candidate, other))) {
      number++;
      candidate = numberedLabel(label, number);
    }
    nextNumber.set(numberKey, number + 1);
    numbered.push(candidate);
    return candidate;
  };
}
