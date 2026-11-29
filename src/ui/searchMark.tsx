import { searchMatchParts } from '../app/search';

/** A result's wording with what was typed in bold, so the eye finds why it matched. */
export function Marked({ text, query }: { text: string; query: string }) {
  return <>{searchMatchParts(text, query).map((part) =>
    part.start === undefined ? part.text : <b key={part.start}>{part.text}</b>)}</>;
}
