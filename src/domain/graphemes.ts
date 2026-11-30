/** Split whole graphemes where supported, otherwise preserve whole Unicode code points. */
export function graphemes(text: string): string[] {
  if (!Intl?.Segmenter) return Array.from(text);
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  return Array.from(segmenter.segment(text), (part) => part.segment);
}
