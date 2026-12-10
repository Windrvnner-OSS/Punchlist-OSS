// @vitest-environment node
import { expect, it } from 'vitest';
import { license, terms, uploadError } from './checklistKnownLossKit';
import { unnamedLossWork } from './checklistUnnamedLossKit';
import { checkLines, deal, itemsIn, val } from './reviewKit';

it('reads the survivor of a Standard selection loss before search', async () => {
  const check = unnamedLossWork('live');
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    const owner = checkLines(check.shared).find(({ item }) => item === terms.id);
    expect(owner).toMatchObject({ result: 'ok', docs: [license.docId] });
    expect(check.agentCalls).toHaveLength(0);
  } finally {
    check.restoreSelection();
    await check.ai.close();
  }
});

it('preserves the exact selection hold for wide Standard work', async () => {
  const check = unnamedLossWork('live', true);
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1' }));
    const owner = checkLines(check.shared).find(({ item }) => item === terms.id);
    expect(owner).toMatchObject({ result: 'unsettled', docs: [], why: `Agreement.pdf: ${uploadError}` });
    expect(check.calls.filter((call) => call.model === 'standard').flatMap(itemsIn).map(({ tag }) => tag))
      .not.toContain(terms.id);
  } finally {
    check.restoreSelection();
    await check.ai.close();
  }
});
