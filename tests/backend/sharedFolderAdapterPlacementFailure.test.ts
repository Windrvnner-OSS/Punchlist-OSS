import { expect, it, vi } from 'vitest';
import { SharedFolderAdapter } from '../../src/backend/sharedFolderAdapter';
import { publishedName } from '../../src/backend/sealedSave';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { processDeadlines } from '../setup/processDeadlines';
import { fixture, save } from './sharedFolderAdapterKit';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

it('reports a placement failure when exact readback proves the save committed', () => {
  const { folder, pending } = fixture();
  const sealed = save();
  const notes: ErrorNote[] = [];
  const adapter = new SharedFolderAdapter({
    ...folder,
    retryWriterFlush: () => true,
  }, pending);
  folder.publishExclusiveBytes(publishedName(sealed), sealed.bytes);
  installErrorNotes((note) => notes.push(note));
  try {
    expect(adapter.save(sealed).status).toBe('committed');
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toContain('EEXIST');
  } finally {
    installErrorNotes(undefined);
  }
});
