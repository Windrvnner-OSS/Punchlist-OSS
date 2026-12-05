// Workbooks the proof hands to the program, written the way a person's Excel file is (through LibreOffice).
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { libreOfficeConverter } from '../../../src/backend/convert';
import { libreOfficeSheets } from '../../../src/backend/spreadsheets';
import { resultValue } from '../../../src/domain/result';
import { portfolioQuestions } from '../../fixtures/portfolioQuestions';

export const SOFFICE = '/usr/bin/soffice';

/** A Q&A log: 2,376 distinct questions (or the first `count`), numbered from 1, each from one of two senders. */
export async function qaWorkbook(dir: string, count?: number) {
  const convert = libreOfficeConverter({ soffice: SOFFICE, profile: path.join(dir, 'office-profile') });
  const questions = portfolioQuestions().slice(0, count);
  const grid = [['No.', 'Question', 'Submitted by'],
    ...questions.map((text, at) => [String(at + 1), text, at % 2 ? 'Buyer counsel' : 'Lender'])];
  const { bytes } = resultValue(await libreOfficeSheets(convert).write('Q&A', grid));
  const file = path.join(dir, 'Q&A log.xlsx');
  writeFileSync(file, bytes);
  return { file, questions };
}
