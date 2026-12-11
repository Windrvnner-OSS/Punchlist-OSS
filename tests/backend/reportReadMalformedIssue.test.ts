// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { read as readReport } from '../../src/backend/reportRead';
import { processTimeout } from '../deadlines';
import { kit, reportId, room } from './reportsFixtures';

vi.setConfig({ testTimeout: processTimeout });

it('A report issue with a heading instead of a title stays reachable', async () => {
  const docs = room();
  const report = docs.find((record) => record.name === 'Insurance Consultant Report.pdf')!;
  const wording = 'Evidence of the required lease endorsement was not provided';
  const { k } = kit(docs, {
    answer: ({ kind, prompt }) => kind === 'report' ? {
      advisor: 'Insurance advisor',
      issues: Array.from({ length: 501 }, (_, index) => ({
        ...(index === 500 ? { heading: wording } : { title: `Issue ${index}` }),
        body: ['The advisor raised an issue. [1]'],
        sources: [{ doc: reportId(prompt), page: 1 }],
      })),
    } : undefined,
  });
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    expect.soft(await readReport(k, report, [], false)).toBeNull();
    const last = await readReport(k, report, [], true);
    expect.soft(last).toMatchObject({ unplaced: 1 });
    expect(notes.some(({ what, text }) => what.includes(report.name) && text.includes(wording))).toBe(true);
  } finally {
    installErrorNotes(undefined);
  }
});
