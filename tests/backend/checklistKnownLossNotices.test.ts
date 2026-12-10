// @vitest-environment node
import { expect, it } from 'vitest';
import { license, notice, permit, terms, uploadError } from './checklistKnownLossKit';
import { unnamedLossWork } from './checklistUnnamedLossKit';
import { checkLines, deal, val } from './reviewKit';

it.each(['upload', 'live'] as const)('reports exact notices on an unnamed known-loss row (%s)', async (kind) => {
  const check = unnamedLossWork(kind);
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    const lines = checkLines(check.shared);
    const owner = lines.find(({ item }) => item === terms.id);
    const peer = lines.find(({ item }) => item === permit.id);
    const exact = kind === 'upload' ? notice : `Agreement.pdf: ${uploadError}`;
    expect(owner?.why?.split(exact)).toHaveLength(2);
    expect(owner?.why).not.toContain('A named arrival was not read.');
    expect(peer).toMatchObject({ result: 'ok', docs: [license.docId] });
    expect(peer?.why).toBeUndefined();
    expect(check.agentCalls).toHaveLength(0);
    expect(owner).toMatchObject({
      result: 'ok', docs: [license.docId], where: [{ docId: license.docId }], why: exact,
    });
  } finally {
    check.restoreSelection();
    await check.ai.close();
  }
});
