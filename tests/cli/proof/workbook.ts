// Workbooks the proof hands to the program, written the way a person's Excel file is (through LibreOffice).
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveInstall } from '../../../src/host/install';
import { libreOfficeConverter } from '../../../src/backend/convert';
import { libreOfficeSheets } from '../../../src/backend/spreadsheets';
import { resultValue } from '../../../src/domain/result';
import { portfolioQuestions } from '../../fixtures/portfolioQuestions';

/** LibreOffice as the app finds it, on Windows too. */
const soffice = () => resolveInstall({ appData: os.tmpdir() }).soffice() ?? '';

/** A Q&A log numbered from 1, with two senders. By default it uses the 2,376 portfolio questions. */
export async function qaWorkbook(dir: string, count?: number, source = portfolioQuestions()) {
  const convert = libreOfficeConverter({ soffice: soffice(), profile: path.join(dir, 'office-profile') });
  const questions = source.slice(0, count);
  const grid = [['No.', 'Question', 'Submitted by'],
    ...questions.map((text, at) => [String(at + 1), text, at % 2 ? 'Buyer counsel' : 'Lender'])];
  const { bytes } = resultValue(await libreOfficeSheets(convert).write('Q&A', grid));
  const file = path.join(dir, 'Q&A log.xlsx');
  writeFileSync(file, bytes);
  return { file, questions };
}
