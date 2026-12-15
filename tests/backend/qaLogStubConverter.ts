import path from 'node:path';
import type { Converter } from '../../src/backend/convert';
import { CSV_SHEET, type Sheet } from '../../src/domain/sheets';
import { scaleWorkbook } from './qaLogScaleWorkbook';

const HEADER = ['No', 'Question', 'Answer'];
const BEFORE: Sheet['grid'] = [HEADER, ['1', 'Who?', '']];
const AFTER: Sheet['grid'] = [HEADER, ['1', 'Who?', 'Me']];

/** The cell edit every save of the stub log makes. */
export const STEPS = [{ kind: 'cell' as const, row: 1, col: 2, value: 'Me' }];

/** The bytes of the stub log: CSV text for a .csv, else bytes the stub converter reads as the sheet "Log". */
export const content = (file: string) =>
  file.endsWith('.csv') ? 'No,Question,Answer\r\n1,Who?,\r\n' : 'original workbook';

/**
 * A converter that reads and edits no real workbook: the file named out* shows the edited cells. An .xls is
 * converted to a one-row workbook on the sheet "Log", which the direct Excel editor then edits.
 */
export function stubConverter(during: () => Promise<void> | void = () => undefined, csv = false) {
  const calls = { edit: 0, sheets: 0, workbook: 0, previewWorkbook: 0 };
  const convert = Object.assign(() => Promise.reject(new Error('no pages')), {
    id: 'stub',
    async sheets(file: string): Promise<Sheet[]> {
      calls.sheets++;
      const grid = path.basename(file).startsWith('out') ? AFTER : BEFORE;
      return [{ name: csv ? CSV_SHEET : 'Log', grid }];
    },
    async edit() {
      calls.edit++;
      await during();
      return new Uint8Array(Buffer.from('edited workbook'));
    },
    async workbook() {
      calls.workbook++;
      await during();
      return new Uint8Array(Buffer.from('new workbook'));
    },
    async previewWorkbook() {
      calls.previewWorkbook++;
      await during();
      return scaleWorkbook(1);
    },
  }) as unknown as Converter;
  return { calls, convert };
}
