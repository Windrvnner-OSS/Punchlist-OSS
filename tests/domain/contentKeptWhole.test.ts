// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { prose } from '../../src/backend/lenient';
import { logName } from '../../src/app/qaLog';
import { folderName } from '../../src/app/dealFolders';

const EDGES = ' \t text with edges \t ';

describe('content is kept exactly as it is given', () => {
  it('keeps the spaces and tabs around each string of a model reply, and drops one of only white space', () => {
    expect(prose([EDGES, ' \t ', 'plain'])).toEqual([EDGES, 'plain']);
  });

  it('names a log and a folder as written', () => {
    expect(logName(' Lender A - vCurrent.xlsx')).toBe(' Lender A - vCurrent');
    expect(folderName('C:\\Deals\\ Kestrel \\')).toBe(' Kestrel ');
  });
});
