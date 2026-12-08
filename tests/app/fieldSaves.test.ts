import { describe, expect, it } from 'vitest';
import { fieldKey, fieldRecord, jumped } from '../../src/app/fieldSaves';

describe('field saves', () => {
  it('names a deal edit by its deal, its sorted fields and its folder path', () => {
    const key = fieldKey('EditDeal', { dealId: 'd1', name: 'A', folder: { path: '01 Legal' }, code: 'X' });
    expect(key).toBe('EditDeal:d1:code,folder,name:"01 Legal"');
  });

  it('names a question field and a response, and nothing for other commands', () => {
    expect(fieldKey('EditQuestionField', { questionId: 'q1', field: 'text' })).toBe('EditQuestionField:q1:text');
    expect(fieldKey('SetResponse', { questionId: 'q1' })).toBe('SetResponse:q1');
    expect(fieldKey('EditFinding', { findingId: 'f1' })).toBeNull();
  });

  it('finds the record a save is of, and a rev that jumped more than one version', () => {
    expect(fieldRecord({ dealId: 'd1' })).toBe('d1');
    expect(fieldRecord(undefined)).toBe('');
    expect(jumped(3, 5)).toBe(true);
    expect(jumped(3, 4)).toBe(false);
    expect(jumped(undefined, 5)).toBe(false);
  });
});
