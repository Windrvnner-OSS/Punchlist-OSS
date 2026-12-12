import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { csvCodec } from '../../../src/adapters/spreadsheet';
import { resultValue } from '../../../src/domain/result';
import { approved, done, type Pc } from './team';

export async function importQaCsv(pc: Pc, root: string, grid: string[][]) {
  const { bytes } = resultValue(await csvCodec.write('Q&A', grid));
  const file = path.join(root, 'Q&A.csv');
  writeFileSync(file, bytes);
  const args = ['import', 'questions', '-f', file, '--deal', '1'];
  const preview = done(await pc.json(...args, '--preview'));
  await approved(pc, ...args, '--preview-id', preview.previewId);
}
