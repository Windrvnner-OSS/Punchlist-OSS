// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { issuesListFile } from '../../src/backend/modelSourceLoading';
import { expectOk } from '../expectOk';
import type { AiOptions } from '../../src/backend/ai';

const bytes = new TextEncoder().encode('%PDF-1.4 issues');
const input = { dealId: 'd1', doc: { docId: 'doc_a', doc: 'Issues.pdf' }, bytes, findings: [], workstreams: [] };

/** a preview whose kept file is a spy, with a keeper that answers as told */
function setup(ensure: () => Promise<Record<string, string>>, keep?: () => never) {
  const release = vi.fn();
  const docs = {
    keepPreviewFile: keep ?? (() => ({ file: '/tmp/preview.pdf', release })),
    wantedPreview: ({ docId, doc }: { docId: string; doc: string }) => ({ docId, name: doc, read: () => bytes }),
    wanted: async () => [],
  };
  const o = { docs, keeper: { ensure }, service: {} } as unknown as Pick<AiOptions, 'docs' | 'keeper' | 'service'>;
  return { release, run: () => issuesListFile(o, vi.fn(), vi.fn(), input, 'fast') };
}

describe('the kept copy of an issues-list preview', () => {
  it('is handed on to the reader, which releases it when the read ends', async () => {
    const { release, run } = setup(async () => ({ doc_a: 'file_1' }));
    const read = await run();
    expectOk(read);
    expect(release).not.toHaveBeenCalled();
    read.value.release();
    expect(release).toHaveBeenCalledOnce();
  });

  it('is not needed to read the preview: a file that cannot be kept only turns off the recovery', async () => {
    const { run } = setup(async () => ({ doc_a: 'file_1' }), () => { throw new Error('No space left on device'); });
    expectOk(await run());
  });

  it('is removed when the file cannot be sent', async () => {
    const { release, run } = setup(async () => { throw new Error('the service is down'); });
    expect((await run()).ok).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  });

  it('is removed when the file left this PC', async () => {
    const { release, run } = setup(async () => ({}));
    expect((await run()).ok).toBe(false);
    expect(release).toHaveBeenCalledOnce();
  });
});
