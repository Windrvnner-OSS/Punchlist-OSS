// @vitest-environment node
import { expect, it } from 'vitest';
import { license, permit, terms } from './checklistKnownLossKit';
import { permitSource, runPlacement } from './checklistPlaceSelectionKit';

it('packs two healthy placed rows without mixing their read credit', async () => {
  const { asks, ownerLines, peerLines, searches } = await runPlacement();
  expect(searches).toBe(1);
  expect(asks).toEqual([{ rows: [terms.id, permit.id], names: [permitSource.name, license.name] }]);
  expect(ownerLines).toMatchObject([{ result: 'ok', docs: [license.docId], where: [{ docId: license.docId }] }]);
  expect(peerLines).toMatchObject([{
    result: 'ok', docs: [permitSource.docId], where: [{ docId: permitSource.docId }],
  }]);
  expect(ownerLines[0].why).toBeUndefined();
  expect(peerLines[0].why).toBeUndefined();
});
