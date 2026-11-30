// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  changedColumnCells, optionOff, pickableValues, selectedRowId, selectedRowIndex, undoKeptLine,
} from '../../src/app/qaView';

const rows = Array.from({ length: 2400 }, (_, i) => ({ id: `q${i + 1}` }));

describe('the row the Q&A list treats as selected', () => {
  it('is the open question when it is in the list', () => {
    expect(selectedRowId(rows, 'q2000', 'q5')).toBe('q2000');
    expect(selectedRowIndex(rows, 'q2000')).toBe(1999);
  });
  it('is the open question even when a filter left it out of the list', () => {
    const filtered = rows.filter((row) => row.id !== 'q2000');
    expect(selectedRowId(filtered, 'q2000', 'q5')).toBe('q2000');
    expect(selectedRowIndex(filtered, 'q2000')).toBe(-1);
  });
  it('keeps an open question whose id is the empty string, as the screen did', () => {
    expect(selectedRowId(rows, '', 'q5')).toBe('');
    expect(selectedRowIndex(rows, '')).toBe(-1);
    expect(selectedRowIndex([{ id: '' }, ...rows], '')).toBe(0);
  });
  it('is the cursor when nothing is open and the cursor row is listed', () => {
    expect(selectedRowId(rows, null, 'q1500')).toBe('q1500');
    expect(selectedRowIndex(rows, null)).toBe(-1);
  });
  it('falls back to the first row when the cursor is not listed or unset', () => {
    expect(selectedRowId(rows, null, 'gone')).toBe('q1');
    expect(selectedRowId(rows, null, null)).toBe('q1');
  });
  it('is null for an empty list and the one row for a single row', () => {
    expect(selectedRowId([], null, 'q1')).toBeNull();
    expect(selectedRowId([{ id: 'only' }], null, 'gone')).toBe('only');
  });
});

describe('what a row says about its changed fields', () => {
  const all = () => true;
  it('groups fields by their column and names them in the order changed', () => {
    const cells = changedColumnCells(['response', 'respondedBy', 'received', 'priority'], {}, all);
    expect([...cells.keys()]).toEqual(['rs', 'rby', 'q', 'pr']);
    expect(cells.get('rs')?.names).toBe('Response');
    expect(cells.get('q')?.names).toBe('Received');
  });
  it('moves a field whose column is hidden to the question cell, naming every such field', () => {
    const hidden = (column: string) => column !== 'rs' && column !== 'stc';
    const cells = changedColumnCells(['response', 'status', 'text', 'workstream', 'unknownField'], {}, hidden);
    expect([...cells.keys()]).toEqual(['q']);
    expect(cells.get('q')?.names).toBe('Response, Status, Question, Workstream, unknownField');
  });
  it('keeps what each field held before, on one line, shortened to 80 characters, blank named', () => {
    const was = { response: 'Fabrikam\n  signed   it', text: 'x'.repeat(200), askedBy: '  \n ', status: 'open' };
    const cells = changedColumnCells(['response', 'text', 'askedBy', 'received'], was, all);
    expect(cells.get('rs')?.was).toEqual(['Fabrikam signed it']);
    expect(cells.get('q')?.was).toEqual([`${'x'.repeat(79)}…`]);
    expect(cells.get('by')?.was).toEqual(['(blank)']);
    expect(changedColumnCells(['received'], was, all).get('q')?.was).toEqual([]);
  });
  it('keeps exactly 80 characters whole', () => {
    const cells = changedColumnCells(['text'], { text: 'y'.repeat(80) }, all);
    expect(cells.get('q')?.was).toEqual(['y'.repeat(80)]);
  });
  it('handles a log update that changed every field of a question', () => {
    const fields = ['priority', 'askedBy', 'text', 'response', 'respondedBy', 'responded', 'status', 'workstream'];
    const cells = changedColumnCells(fields, {}, all);
    expect(cells.size).toBe(7);
    expect(cells.get('q')?.names).toBe('Question, Workstream');
  });
});

describe('the sentence that names questions kept after Undo the last import', () => {
  const numbers = Array.from({ length: 2400 }, (_, i) => i + 1);
  it('says one question stays as it is', () => {
    expect(undoKeptLine([7])).toBe('1 question changed since and stays as it is: Q7.');
  });
  it('lists up to 20 questions with no remainder', () => {
    expect(undoKeptLine(numbers.slice(0, 20))).toBe(
      `20 questions changed since and stay as they are: ${numbers.slice(0, 20).map((n) => `Q${n}`).join(', ')}.`,
    );
  });
  it('lists the first 20 and counts the rest with thousands separators', () => {
    expect(undoKeptLine(numbers)).toBe(
      `2,400 questions changed since and stay as they are: ${numbers.slice(0, 20).map((n) => `Q${n}`).join(', ')}`
      + ' and 2,380 more.',
    );
  });
});

describe('the choices a pick list offers', () => {
  const options = [
    { v: 'a', text: 'A' }, { v: 'b', text: 'B', off: true }, { v: 'c', text: 'C', off: false }, { v: 'd', text: 'D' },
  ];
  it('lists the values that can be picked, in order', () => {
    expect(pickableValues(options)).toEqual(['a', 'c', 'd']);
    expect(pickableValues([])).toEqual([]);
  });
  it('says whether a value is turned off, false for one that is not offered', () => {
    expect(optionOff(options, 'b')).toBe(true);
    expect(optionOff(options, 'c')).toBe(false);
    expect(optionOff(options, 'missing')).toBe(false);
  });
});
