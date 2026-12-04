import { firstReadableVersionData } from '../domain/versions';
import type { Conflict, RecordConflict, State } from './state';

const NAME_LIMIT = 60;

/** A title cut to fit inside a sentence. */
const shortened = (text: string): string =>
  (text.length > NAME_LIMIT ? `${text.slice(0, NAME_LIMIT - 1).trimEnd()}…` : text);

/** A finding named in a sentence. Findings have no number; they are named by their title. */
export const findingName = (title: string | undefined): string =>
  (title ? `The finding “${shortened(title)}”` : 'This finding');

/** The fields a version of a record may carry, read only for naming it. */
type VersionData = { text?: string; name?: string; layer?: string; n?: number; title?: string } | null;

function itemLabel(s: State, c: Conflict, data: VersionData): string {
  const text: string = s.items[c.id]?.text ?? data?.text ?? '';
  return text ? `The checklist item “${shortened(text)}”` : 'This checklist item';
}

function firmListLabel(s: State, c: Conflict, data: VersionData): string {
  const list = s.firmList[c.id] ?? data;
  return list?.layer === 'broad' || !list?.name ? 'The general list' : `The ${list.name} list`;
}

/** What a record in a clash is called when the app has to name it. */
export function conflictLabel(s: State, c: RecordConflict): string {
  const data = firstReadableVersionData(c.versions) as VersionData;
  if (c.kind === 'familyLink') return 'This document family link';
  if (c.kind === 'item') return itemLabel(s, c, data);
  if (c.kind === 'firmList') return firmListLabel(s, c, data);
  if (c.kind === 'question') return `Q${s.questions[c.id]?.n ?? data?.n ?? ''}`;
  if (c.kind === 'finding') return findingName(s.findings[c.id]?.title ?? data?.title);
  return s.deals[c.id]?.name ?? data?.name ?? 'This deal';
}
