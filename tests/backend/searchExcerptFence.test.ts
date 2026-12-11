// @vitest-environment node
/** A document search's excerpts reach the chat agent fenced as data, over a data room of deal scale (#1709). */
import { expect, it } from 'vitest';
import { ask, doc, setup } from './folderReadKit';
import { fenced } from './fence';

it('fences a document search excerpt from a ranking of 2,000 documents', async () => {
  const sites = ['Alder', 'Birch', 'Cedar', 'Dogwood', 'Elm', 'Fir', 'Grove'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const names = sites.flatMap((site) => months.flatMap((month) => Array.from({ length: 24 }, (_, year) =>
    `vdr/${site} Credit Agreement Compliance Certificate - ${month} ${2002 + year}.pdf`)));
  const records = names.map((name) => doc(name));
  expect(records).toHaveLength(2_016);
  const excerpt = 'The lock-up ratio is 1.25x.';
  const turn = (_call: unknown, index: number) => (index === 1
    ? { tool: 'search', what: 'documents', query: 'credit agreement' }
    : { text: 'Done.', sources: [] });
  const s = setup(records, turn, { helps: () => ({ text: [[{ sentence: excerpt, absent: true }]], sources: [] }) });
  await s.ai.answer(ask('What is the credit agreement lock-up ratio?'));
  expect(s.turns.length).toBeGreaterThan(1);
  expect(s.turns[1].prompt).toContain('Page 1 of 252.');
  expect(s.turns[1].prompt).toMatch(fenced(`${excerpt} [^absent]`));
});
