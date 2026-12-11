// @vitest-environment node
import { expect, it } from 'vitest';
import type { AiDocs } from '../../src/backend/ai';
import { agreement, license, terms } from './checklistKnownLossKit';
import { wantedChecklistDocs } from './checklistSelectionKit';
import { checkLines, deal, itemsIn, Mem, sentNames, setup, val } from './reviewKit';

it('writes exact upload failures when a correction without required places cannot send any files', async () => {
  const records = [agreement, license];
  const shared = new Mem();
  const wanted = wantedChecklistDocs(records);
  const failures = new Map([
    [agreement.name, 'The agreement pages could not be read.'],
    [license.name, 'The permit pages could not be read.'],
  ]);
  const failedUploads: string[] = [];
  let replied = false;
  const correctionFiles: AiDocs['wanted'] = async (id, ids) => {
    if (replied) {
      for (const file of await check.svc.list()) await check.svc.remove(file.id);
    }
    return wanted(id, ids);
  };
  const check = setup((call) => {
    const rows = itemsIn(call);
    if (!rows.length) return '{}';
    replied = true;
    return { items: rows.map(({ tag }) => ({ id: tag, result: 'unusable' })) };
  }, { d1: records }, {
    shared, wanted: correctionFiles, installId: 'office',
    checklist: () => ({ broad: [terms], product: [], sector: [] }),
  });
  const upload = check.svc.upload.bind(check.svc);
  check.svc.upload = async (input) => {
    const name = records.find(({ name }) => input.name.endsWith(name))?.name;
    const reason = replied && name && failures.get(name);
    if (!reason || !name) return upload(input);
    failedUploads.push(name);
    throw Object.assign(new Error(reason), { status: 415, provider: 'stand-in', model: 'standard' });
  };
  try {
    await deal(check.repo);
    val(await check.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(check.calls.filter((call) => itemsIn(call).length).map((call) => [call.model, sentNames(call)]))
      .toEqual([['standard', [agreement.name, license.name]]]);
    expect(failedUploads.sort()).toEqual([agreement.name, license.name]);
    const why = 'Agreement.pdf: stand-in (standard): The agreement pages could not be read. '
      + 'Permit.pdf: stand-in (standard): The permit pages could not be read.';
    expect(checkLines(shared).filter(({ item }) => item === terms.id))
      .toMatchObject([{ result: 'unsettled', docs: [], why }]);
  } finally {
    await check.ai.close();
  }
});
