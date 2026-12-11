// @vitest-environment node
import { expect, it } from 'vitest';
import { agreement, license, permit, terms } from './checklistKnownLossKit';
import { exhibit, failure, replacement, withHeldReplacement } from './checklistHeldReplacementKit';

it('holds a new loss in a routed replacement after the named arrival returns', async () => {
  await withHeldReplacement(true, ({ asks, lines, replacementSelection }) => {
    expect(replacementSelection).toEqual({
      records: [replacement.docId, agreement.docId],
      unresolved: [exhibit.docId],
    });
    expect(asks).toEqual([[license.name]]);
    const owner = lines.filter(({ item }) => item === terms.id);
    expect(owner).toMatchObject([{ result: 'unsettled', docs: [] }]);
    expect(owner[0].why.split(`Exhibit.pdf: ${failure}`)).toHaveLength(2);
    const peer = lines.filter(({ item }) => item === permit.id);
    expect(peer).toMatchObject([{ result: 'ok', docs: [license.docId] }]);
    expect(peer[0].why).toBeUndefined();
  }, true);
});
