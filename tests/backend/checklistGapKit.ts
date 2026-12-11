import { recordsIn, type Call } from './reviewKit';
import { recordId } from './checklistImportAiKit';

export const isPhrase = (c: Call) => c.prompt.includes('Write one question for the counterparty');
// each point is asked by its record id (#1162): "[gap] …" under its id
const tagged = (c: { prompt: string }) => recordsIn(c.prompt)
  .filter((r) => /^(?:i|f)_[0-9A-Za-z]+$/.test(r.tag) && /^\[(?:gap|finding)\] /.test(r.text))
  .map((r) => ({ id: r.tag, line: r.text }));
export const lines = (c: { prompt: string }) => tagged(c).map((x) => x.line);
export const ids = (c: { prompt: string }) => tagged(c).map((x) => x.id);
const kindOf = (i: number) => (i % 5 ? 'gap' : 'finding') as 'gap' | 'finding';
export const points = (n: number) => Array.from({ length: n }, (_, i) => ({
  kind: kindOf(i), id: recordId(kindOf(i), i), what: `Point ${i + 1}`, need: i % 5 ? `The signed copy ${i + 1}` : '',
}));
export const answer = (c: Call) => ({
  items: tagged(c).map(({ id, line }) => ({ id, text: `Q for ${line.split(' — ')[0]}` })),
});
export const cut = () => { throw Object.assign(new Error('cut off'), { code: 'cutoff' }); };
