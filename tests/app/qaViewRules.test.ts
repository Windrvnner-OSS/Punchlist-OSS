// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { changedColumnCells } from '../../src/app/qaView';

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
