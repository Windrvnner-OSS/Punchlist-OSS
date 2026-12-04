import { settled, type Result } from '../domain/result';
import type { DeckComment } from './deckComments';
import type { ChangeList } from './convert';
import { asData } from './documentData';
import { trackedChangesPrompt } from './fencedPrompts';
import type { ChangeShare } from './limits';
import type { SpeakerNote } from './officeMarginalia';

function listSize(total: number, share: ChangeShare): number {
  const listed = Math.floor(total / 2 ** share.halvings);
  share.listed += listed;
  return listed;
}

export function countComments(passages: ChangeList['passages']): number {
  let count = 0;
  for (const passage of passages) {
    for (const change of passage.changes) if (change.kind === 'comment') count++;
  }
  return count;
}

export async function changeLines(
  id: string, comments: number, share: ChangeShare, read?: () => Promise<Result<ChangeList>>,
): Promise<string[]> {
  const lines: string[] = [];
  if (comments) lines.push(`  ${id} has ${comments} comments.`);
  const result = read && await settled(read);
  const passages = result && result.ok ? result.value.passages : [];
  if (result && result.ok && passages.length) {
    lines.push(trackedChangesPrompt(id, passages, listSize(passages.length, share), result.value.complete));
  }
  if (countComments(passages) < comments) {
    lines.push('  Some comments are in parts of the file this list does not reach.');
  }
  return lines;
}

export async function notesLines(
  id: string, count: number, share: ChangeShare, read?: () => Promise<Result<SpeakerNote[]>>,
): Promise<string[]> {
  const lines = [`  ${id} has speaker notes on ${count} slides.`];
  const result = read && await settled(read);
  const notes = result && result.ok ? result.value : [];
  const listed = listSize(notes.length, share);
  if (listed) lines.push(asData(notes.slice(0, listed).map((note) => `slide ${note.slide}: ${note.text}`).join('\n')));
  if (notes.length > listed) lines.push(`  Speaker notes for ${notes.length - listed} more slides are omitted here.`);
  if (notes.length < count) lines.push('  Some speaker notes could not be read.');
  return lines;
}

export function commentLine(location: string, comment: { by: string; at: string; text: string }): string {
  const author = comment.by ? ` by ${comment.by}` : '';
  const date = comment.at ? ` on ${comment.at}` : '';
  return `${location}${author}${date}: ${comment.text}`;
}

export function deckCommentLines(
  id: string, comments: DeckComment[], share: ChangeShare,
): string[] {
  const lines = [`  ${id} has ${comments.length} comments.`];
  const listed = listSize(comments.length, share);
  if (listed) {
    lines.push(asData(comments.slice(0, listed).map((comment) =>
      commentLine(comment.slide ? `slide ${comment.slide}` : 'presentation', comment)).join('\n')));
  }
  if (comments.length > listed) lines.push(`  ${comments.length - listed} more comments are omitted here.`);
  return lines;
}
