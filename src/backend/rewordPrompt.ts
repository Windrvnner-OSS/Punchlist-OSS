import { foldWhitespace } from '../domain/whitespace';
import { asData } from './documentData';
/** What `reword` asks for a part of a checklist, its items numbered per prompt as they carry no ids (#1162). */
export function rewordPrompt(part: string[]): string {
  const intro = ['These are items of a due diligence checklist for project-finance deals. Each will be checked',
    'against a deal\'s documents, so each should say plainly one thing that must be true.'].join(' ');
  const asking = ['Propose new wording only for an item that is unclear (shorthand, an abbreviation a reader may not',
    'know, a bare noun). Keep its meaning exactly: add nothing, drop nothing, keep every figure. Write each item as',
    'one plain sentence saying what must be true. Leave out every item that reads well already.'].join(' ');
  const items = part.map((t, n) => `${n + 1}: ${foldWhitespace(t)}`).join('\n');
  const shape = 'Reply as JSON: {"items": [{"n": 3, "text": "…"}]}';
  return `${intro}\n${asData(items)}\n\n${asking}\n${shape}`;
}
