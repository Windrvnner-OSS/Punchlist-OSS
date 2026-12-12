// @vitest-environment node
import { expect, it } from 'vitest';
import { openFindingsForResponses } from '../../src/backend/aiRecordProjections';
import { finding, setup, val } from './aiKit';

it('refreshes the brief when a finding is edited or restored with a stale embedded revision', async () => {
  const { ai, repo, calls } = setup(({ prompt }) => ({
    paragraphs: [prompt.includes('Consent is missing') ? 'Consent is missing.' : 'Consent has arrived.'],
  }));
  try {
    await finding(repo, 'f_1', 'Consent is missing', { rev: 0 });
    expect(val(await ai.dealBrief('d1')).paragraphs).toEqual(['Consent is missing.']);
    expect(val(await ai.dealBrief('d1')).paragraphs).toEqual(['Consent is missing.']);
    expect(calls).toHaveLength(1);

    await finding(repo, 'f_1', 'Consent has arrived', { rev: 0 }, 1);
    expect(val(await ai.dealBrief('d1')).paragraphs).toEqual(['Consent has arrived.']);

    val(await repo.transaction({ writes: [], deletes: [{ kind: 'finding', id: 'f_1', expectedRev: 2 }] }));
    expect(val(await ai.dealBrief('d1')).paragraphs).toEqual([]);
    await finding(repo, 'f_1', 'Consent is missing', { rev: 0 });
    expect(val(await ai.dealBrief('d1')).paragraphs).toEqual(['Consent is missing.']);
    expect(calls).toHaveLength(3);
  } finally {
    await ai.close();
    await repo.close();
  }
});

it('projects the repository revision when checking responses against an edited finding', async () => {
  const { ai, repo } = setup(() => ({}));
  try {
    await finding(repo, 'f_1', 'Consent is missing', { rev: 0 });
    await finding(repo, 'f_1', 'Consent has arrived', { rev: 0 }, 1);
    const rows = val(await repo.list('finding', 'd1'));
    expect(openFindingsForResponses(rows)).toMatchObject([{ id: 'f_1', rev: 2, title: 'Consent has arrived' }]);
  } finally {
    await ai.close();
    await repo.close();
  }
});
