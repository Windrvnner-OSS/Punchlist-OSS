import { foldWhitespace } from '../domain/whitespace';
import { asData } from './documentData';
/** What `reword` asks for a part of a checklist, its items numbered per prompt as they carry no ids (#1162). */
export function rewordPrompt(part: string[]): string {
  const intro = ['These are items of a due diligence checklist for deals. Each will be checked',
    'against a deal\'s documents, so each should say plainly one thing that must be true.'].join(' ');
  const asking = ['Propose new wording only for an item that is unclear (shorthand, an abbreviation a reader may not',
    'know, a bare noun). Keep its meaning exactly: add nothing, drop nothing, keep every figure. Write each item as',
    'one plain sentence saying what must be true. Split only independent conditions joined by “and”, where each',
    'condition must independently be true or provided. Write the parts in source order so each can stand alone.',
    'Leave out items that need neither a rewrite nor a split.'].join(' ');
  const items = part.map((t, n) => `${n + 1}: ${foldWhitespace(t)}`).join('\n');
  const shape = 'Reply as JSON: {"items": [{"n": 3, "text": "…"}, {"n": 5, "parts": ["…", "…"]}]}. '
    + 'For each position, give either "text" or "parts".';
  return `${intro}\n${asData(items)}\n\n${asking}\n${shape}`;
}
