// @vitest-environment node

export const range = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => from + k);

export const lines = ({ prompt }: { prompt: string }) => prompt.split('\n')
  .filter((line) => /^\d+: /.test(line)).map((line) => line.replace(/^\d+: /, ''));
export const isSame = (c: { prompt: string }) => c.prompt.includes('ask for exactly the same thing');
/** how many items at the top of the call are being asked about, and those items */
export const asking = (c: { prompt: string }) => Number(/Items 1 to (\d+)/.exec(c.prompt)![1]);
export const mineIn = (c: { prompt: string }) => lines(c).slice(0, asking(c));
/** the record id of the `i`th point to phrase, shaped as the app gives it: an item id for a gap, else a finding id */
export const recordId = (kind: 'gap' | 'finding', i: number) =>
  (kind === 'gap' ? `i_${i.toString(16).padStart(24, '0')}` : `f_${String(i).padStart(26, '0')}`);
