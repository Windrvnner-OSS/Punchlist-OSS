import { describe, expect, it } from 'vitest';
import { shortNamesIn } from '../../src/backend/shortNames';

describe('short names the paths spell out', () => {
  it('reads an abbreviation beside the phrase it stands for, one initial per word, joining words skipped', () => {
    const paths = [
      'Room/Offtake/Power Purchase Agreement (PPA).pdf',
      'Room/EPC - Engineering, Procurement and Construction Contract.pdf',
      'Room/O&M/Operation and Maintenance Agreement (O&M).pdf',
    ];
    expect(shortNamesIn(paths)).toEqual({
      PPA: 'power purchase agreement',
      EPC: 'engineering procurement and construction',
      'O&M': 'operation and maintenance',
    });
  });
  it('does not guess: no phrase whose initials fit, letters inside words, or a path in capitals only', () => {
    expect(shortNamesIn([
      'Room/FINAL/Shareholders Agreement.pdf',
      'Room/SHA notes.pdf',
      'ROOM/PILOT PROGRAM/PAYMENT IN LIEU OF TAXES.PDF',
    ])).toEqual({});
    // both forms in one folder or file name: a deal folder's name is not what a file's abbreviation stands for
    expect(shortNamesIn([
      'Project Proseware Acquisition/03 Offtake/PPA.pdf',
      'Execution Package Copy/EPC.pdf',
    ])).toEqual({});
  });
});
