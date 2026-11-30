// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  changedAndDeletedOn, keptFieldKeys, otherVersionsLabel, pickedVersion, queuePosition, shownFields, statusField,
} from '../../src/app/conflictView';

const queue = Array.from({ length: 150 }, (_, i) => ({ id: `c${i + 1}` }));
const ids = queue.map(({ id }) => id);
type Extra = { deleted?: boolean; here?: boolean };
const version = (id: string, from: string, extra: Extra = {}) => ({ id, from, ...extra });

describe('the place of a record in its queue', () => {
  it('is its index among 150 records, whether the queue holds records or ids', () => {
    expect(queuePosition(queue, 'c120')).toBe(119);
    expect(queuePosition(ids, 'c120')).toBe(119);
  });
  it('is -1 when the record is not in the queue, or the queue is empty', () => {
    expect(queuePosition(queue, 'gone')).toBe(-1);
    expect(queuePosition([], 'c1')).toBe(-1);
  });
  it('is 0 for a queue of one', () => {
    expect(queuePosition([{ id: 'only' }], 'only')).toBe(0);
  });
  it('is the given place when the record is missing, as the Resolve dialog starts at the first', () => {
    expect(queuePosition(ids, 'gone', 0)).toBe(0);
    expect(queuePosition(ids, 'c7', 0)).toBe(6);
  });
});

describe('where a record was changed and where it was deleted', () => {
  it('names the PCs of both sides of a change and delete', () => {
    const versions = [version('a', 'Ann', { deleted: true }), version('b', 'Bo'), version('c', 'Cy')];
    expect(changedAndDeletedOn(versions)).toEqual({ changedOn: 'Bo and Cy', deletedOn: 'Ann' });
  });
  it('has an empty deleted side when two PCs both changed it', () => {
    const sides = changedAndDeletedOn([version('a', 'Ann'), version('b', 'Bo')]);
    expect(sides).toEqual({ changedOn: 'Ann and Bo', deletedOn: '' });
  });
  it('has empty sides without versions', () => {
    expect(changedAndDeletedOn([])).toEqual({ changedOn: '', deletedOn: '' });
  });
});

describe('a deleted side that is this PC', () => {
  const versions = [version('a', 'Ann', { deleted: true, here: true }), version('b', 'Bo'), version('c', 'Cy')];
  it('is named by its PC in the change and delete sides', () => {
    expect(changedAndDeletedOn(versions)).toEqual({ changedOn: 'Bo and Cy', deletedOn: 'Ann' });
  });
  it('is called This PC when it is set aside, and by name when it is picked around', () => {
    expect(otherVersionsLabel(versions, 'b')).toBe('This PC’s version and Cy’s version');
    expect(otherVersionsLabel(versions, 'a')).toBe('Bo’s version and Cy’s version');
  });
});

describe('the versions a choice sets aside', () => {
  const two = [version('a', 'Ann', { here: true }), version('b', 'Bo')];
  const three = [...two, version('c', 'Cy')];
  it('names this PC and the others when nothing is picked', () => {
    expect(otherVersionsLabel(two, null)).toBe('This PC’s version and Bo’s version');
  });
  it('leaves out the picked version', () => {
    expect(otherVersionsLabel(two, 'a')).toBe('Bo’s version');
    expect(otherVersionsLabel(three, 'b')).toBe('This PC’s version and Cy’s version');
    expect(otherVersionsLabel(three, 'zzz')).toBe('This PC’s version and Bo’s version and Cy’s version');
  });
  it('finds the picked version, or nothing', () => {
    expect(pickedVersion(three, 'c')).toBe(three[2]);
    expect(pickedVersion(three, null)).toBeUndefined();
    expect(pickedVersion(three, 'zzz')).toBeUndefined();
  });
});

describe('the fields a screen shows', () => {
  const fields: [string, string][] = [['text', 'Text'], ['status', 'Status'], ['response', 'Response']];
  it('keeps the fields that are shown, in the screen order', () => {
    expect(shownFields(fields, ['response', 'text'])).toEqual([fields[0], fields[2]]);
    expect(shownFields(fields, [])).toEqual([]);
  });
  it('finds the status field only when it rides on the line', () => {
    expect(statusField(fields, true)).toBe(fields[1]);
    expect(statusField(fields, false)).toBeUndefined();
    expect(statusField([fields[0]], true)).toBeUndefined();
  });
});

describe('the cells a Q&A log kept', () => {
  it('splits the response from the other fields', () => {
    expect(keptFieldKeys({ response: 'x', status: 'Open', owner: 'Ann' }))
      .toEqual({ hasResponse: true, others: ['status', 'owner'] });
  });
  it('keeps the other fields in the order the log kept them, across several keys', () => {
    const kept = { owner: 'a', status: 'b', response: 'c', due: 'd', text: 'e' };
    expect(keptFieldKeys(kept).others).toEqual(['owner', 'status', 'due', 'text']);
  });
  it('has no response when the log kept none, and nothing when it kept nothing', () => {
    expect(keptFieldKeys({ status: 'Open' })).toEqual({ hasResponse: false, others: ['status'] });
    expect(keptFieldKeys({})).toEqual({ hasResponse: false, others: [] });
  });
});
