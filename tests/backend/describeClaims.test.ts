// @vitest-environment node
// A description round that stops because the service cannot be reached lets go of this PC's claims on the documents it
// was describing, so another PC may describe them; and the host's stop ends a description round's model calls (#2009).
import { expect, it, vi } from 'vitest';
import { currentStopSignal } from '../../src/backend/signInToken';
import { stopCut } from '../../src/backend/stopCut';
import { bare, FA, searching, SIDE } from './aiKit';
import { Mem } from '../adapters/memRepo';
import { checkLines } from './reviewKit';

type ClaimLine = { claim?: { keys: string[] }; release?: { keys: string[] } };
const describeKeys = (lines: ClaimLine[], kind: 'claim' | 'release') =>
  lines.flatMap((line) => line[kind]?.keys ?? []).filter((key) => key.startsWith('describe:'));

it('lets go of its description claims when the service cannot be reached mid-round', async () => {
  const shared = new Mem();
  const s = searching(() => ({ text: 'ok', sources: [] }), 'lender step-in', {
    d1: [bare(FA, 'lender'), bare(SIDE, 'step-in')],
  }, { describes: true, shared });
  // the second document cannot be sent: the service is gone
  const upload = s.svc.upload.bind(s.svc);
  s.svc.upload = async (file) => {
    if (file.name.includes('Side')) throw Object.assign(new Error('offline'), { code: 'unreachable' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    return upload(file);
  };
  s.ai.describeSoon('d1', s.recs.d1.map((record) => record.docId));
  await s.ai.described('d1');
  const lines = checkLines(shared);
  const claimed = describeKeys(lines, 'claim');
  expect(claimed).toHaveLength(2);
  expect(describeKeys(lines, 'release').sort()).toEqual(claimed.sort());
});

it('the host\'s stop ends a description round\'s model call and lets go of its claims', async () => {
  const shared = new Mem();
  const stopping = new AbortController();
  const s = searching(() => ({ text: 'ok', sources: [] }), 'lender', { d1: [bare(FA, 'lender')] }, {
    describes: true, shared, stopping: stopping.signal,
  });
  let held = 0;
  const answer = s.svc.script;
  s.svc.script = async (call) => {
    if (!/^Describe the document/.test(call.prompt)) return answer(call);
    held++;
    // a held call ends only when the stop it runs under does, as a connector's does
    const stop = currentStopSignal();
    await new Promise<void>((done) => stop?.addEventListener('abort', () => done(), { once: true }));
    throw stopCut(undefined, stop?.reason);
  };
  s.ai.describeSoon('d1', s.recs.d1.map((record) => record.docId));
  await vi.waitFor(() => expect(held).toBe(1));
  stopping.abort(new Error('The host is stopping'));
  await s.ai.described('d1');
  const lines = checkLines(shared);
  expect(describeKeys(lines, 'release')).toEqual(describeKeys(lines, 'claim'));
  expect(s.recs.d1[0].summary).toBeUndefined();
});
