import { expect, it, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { MODEL, pc, standInConverter, tmp, val } from './docsKit';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));


/** #2269: an attached file's read error is saved when its read fails and cleared when a later read succeeds */
it('saves the read error of an attached sheet and clears it once the sheet reads', async () => {
  const root = tmp();
  const base = standInConverter();
  let broken = true;
  const sheets = async (file: string) => {
    if (broken) throw new Error('not a spreadsheet');
    return base.convert.sheets!(file);
  };
  const convert = Object.assign(base.convert.bind(null), { id: 'stand-in', sheets });
  const a = pc(root, 'office', undefined, { convert });
  val(await a.docs.attach('d1', { name: 'Model.xlsx', bytes: MODEL }));
  expect(a.docs.records('d1')[0].readError).toMatch(/not a spreadsheet/);
  broken = false;
  await a.docs.index('d1', []);
  await a.docs.settled('d1');
  expect(a.docs.records('d1')[0].readError).toBeUndefined();
}, processTimeout);
