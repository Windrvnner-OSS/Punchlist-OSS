// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { shortNamesIn } from '../../src/backend/shortNames';

describe('short names the paths spell out', () => {
  it('reads an abbreviation beside its phrase, one initial per word, skipping joining words', () => {
    expect(shortNamesIn([
      'Room/Offtake/Power Purchase Agreement (PPA).pdf',
      'Room/EPC - Engineering, Procurement and Construction Contract.pdf',
      'Room/O&M/Operation and Maintenance Agreement (O&M).pdf',
    ])).toEqual({ PPA: 'power purchase agreement', EPC: 'engineering procurement and construction',
      'O&M': 'operation and maintenance' });
  });

  it('requires a fitting phrase and an abbreviation outside other words in a mixed-case path', () => {
    expect(shortNamesIn([
      'Room/FINAL/Shareholders Agreement.pdf',
      'Room/SHA notes.pdf',
      'ROOM/PILOT PROGRAM/PAYMENT IN LIEU OF TAXES.PDF',
    ])).toEqual({});
  });

  it('requires both forms in the same folder or file name', () => {
    expect(shortNamesIn([
      'Project Proseware Acquisition/03 Offtake/PPA.pdf',
      'Execution Package Copy/EPC.pdf',
    ])).toEqual({});
  });
});
