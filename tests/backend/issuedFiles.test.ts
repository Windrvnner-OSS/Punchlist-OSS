// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { inJobFiles, issuedFile, noteIssued } from '../../src/backend/issuedFiles';
import { withCallRun } from '../../src/backend/callTrace';
import type { SourceRecord } from '../../src/backend/sourceRecord';

const from = (dealId: string): SourceRecord => ({ from: { dealId }, docId: 'doc_a' });

describe('the files a job was given', () => {
  it('are noted only inside a job', () => {
    noteIssued('file_1', 'doc_a', [from('d1')]);
    expect(issuedFile('file_1')).toBeUndefined();
    inJobFiles(() => {
      noteIssued('file_1', 'doc_a', [from('d1')]);
      expect(issuedFile('file_1')).toEqual({ key: 'doc_a', sources: [from('d1')] });
    });
  });

  it('gather each distinct source once', () => inJobFiles(() => {
    noteIssued('file_1', 'doc_a', [from('d1')]);
    noteIssued('file_1', 'doc_a', [from('d1'), from('d2')]);
    expect(issuedFile('file_1')?.sources).toEqual([from('d1'), from('d2')]);
  }));

  it('are not seen by a job started from inside another (detached follow-up work)', () => inJobFiles(async () => {
    noteIssued('file_1', 'doc_a', [from('d1')]);
    await withCallRun('describe', async () => expect(issuedFile('file_1')).toBeUndefined());
    expect(issuedFile('file_1')).toBeDefined();
  }));
});
