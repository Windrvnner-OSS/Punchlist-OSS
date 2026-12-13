// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { handledFiles, type Folder } from '../../src/domain/model';
import { folderIndexCounts, liveFolders } from '../../src/app/indexing';

const folder = (over: Partial<Folder>): Folder =>
  ({ path: '/room', label: 'Room', files: 10, size: '1 MB', indexed: 0, reviewed: 0, ...over });

describe('#428 files that could not be read', () => {
  it('count as handled but never as indexed', () => {
    const f = folder({ indexed: 7, unread: 3 });
    expect(f.indexed).toBe(7);
    expect(handledFiles(f)).toBe(10);
  });

  it('a folder with no unread count is handled as it was indexed', () => {
    expect(handledFiles(folder({ indexed: 4 }))).toBe(4);
  });

  it('the deal totals show the unread files beside the indexed ones', () => {
    const folders = [folder({ indexed: 6, unread: 4 }), folder({ path: '/two', files: 5, indexed: 5 })];
    expect(folderIndexCounts(folders)).toEqual({ files: 15, indexed: 11, unread: 4 });
  });

  it('live progress carries the unread count into the deal view', () => {
    const own = [folder({})];
    const live = { d1: { folders: [folder({ indexed: 6, unread: 4 })] } };
    const [shown] = liveFolders({ indexing: live }, { id: 'd1', folders: own });
    expect(shown.unread).toBe(4);
    expect(handledFiles(shown)).toBe(shown.files);
  });
});
