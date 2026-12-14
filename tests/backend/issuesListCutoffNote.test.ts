// @vitest-environment node
import { expect, it, onTestFinished } from 'vitest';
import { issuesListReplies } from '../../src/backend/issuesListReplies';
import { cutOff } from '../../src/backend/limits';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';

// No error is thrown away: points kept from a cut-off sorting reply still note the cut-off.
it('keeps the points before the cut and notes the cut-off', async () => {
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  onTestFinished(() => installErrorNotes(undefined));
  const text = '{"points":[{"p":1,"workstream":"Legal"},{"p":2,"workstream":"Legal"},{"p":3,"work';
  const askJson = async () => { throw cutOff('The reply hit the length limit', text); };
  const kept: string[] = [];
  const { askIssueSort } = issuesListReplies(askJson, (reply) => kept.push(reply));
  const points = await askIssueSort({ model: 'm', prompt: 'p', files: [] } as never, () => false);
  expect(points.map((point) => point.p)).toEqual([1, 2]);
  expect(kept).toEqual([]);
  expect(notes.map((note) => note.text).join('\n')).toContain('The reply hit the length limit');
});
