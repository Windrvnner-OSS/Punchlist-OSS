// @vitest-environment node
import { expect, it } from 'vitest';
import { license, permit, terms } from './checklistKnownLossKit';
import { failure, replacement, withHeldReplacement } from './checklistHeldReplacementKit';

it.each([false, true])('evaluates routed evidence without bypassing a new hold (%s)', async (newLoss) => {
  await withHeldReplacement(newLoss, ({ asks, lines }) => {
    expect(asks).toEqual(newLoss ? [[license.name]] : [[license.name], [replacement.name]]);
    const owner = lines.find(({ item }) => item === terms.id);
    if (newLoss) {
      expect(owner).toMatchObject({ result: 'unsettled', docs: [] });
      expect(owner?.why).toContain(`Exhibit.pdf: ${failure}`);
    } else {
      expect(owner).toMatchObject({
        result: 'ok', docs: [replacement.docId], where: [{ docId: replacement.docId }],
      });
      expect(owner?.why).not.toContain('A named arrival was not read.');
    }
    expect(owner?.why?.split(`Agreement.pdf: ${failure}`)).toHaveLength(2);
    expect(lines.find(({ item }) => item === permit.id)?.why).toBeUndefined();
  });
});
