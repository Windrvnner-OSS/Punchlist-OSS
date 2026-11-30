// @vitest-environment node
// Editing the control file's `limits.modelTextMax` changes how long a text the model may write into a record.
import { expect, it, vi } from 'vitest';
import { setup, doc, val, nth, type Call } from './reviewKit';

const setting = vi.hoisted(() => ({ modelTextMax: 30_000 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get modelTextMax() { return setting.modelTextMax; } };
  return { ...actual, control: { ...actual.control, limits } };
});

const FA = doc(1, 'Credit Agreement.pdf', { summary: 'Senior credit agreement.', keywords: ['lock-up'] });
const isDraft = (c: Call) => c.prompt.includes('Draft a response to this question');

it.each([1000, 5000, 30_000])(
  'sends back a draft longer than %i characters' +
  ', as limits.modelTextMax says',
  async (most) => {
  setting.modelTextMax = most;
  const texts = ['a'.repeat(most + 1), 'a'.repeat(most)];
  let asked = 0;
  const s = setup(
    (c) =>
      isDraft(c)
        ? { status: 'found', text: texts[Math.min(asked++, 1)], sources: [{ doc: nth(c, 1), page: 1 }] }
        : {},
    { d1: [FA] },
  );
  const r = val(await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'What is the lock-up ratio?' }));
  const drafts = s.calls.filter(isDraft);
  expect(drafts).toHaveLength(2);
  expect(drafts[1].prompt).toContain(`"text" must be under ${most.toLocaleString('en-US')} characters`);
  expect(r.text).toHaveLength(most);
  setting.modelTextMax = 30_000;
});
