import { z } from 'zod';
import { fail, notFound, ok, settled } from '../../domain/result';
import { defineAction } from '../action';

export const TeamFolder = defineAction({
  name: 'TeamFolder',
  description: 'Read or switch the Punchlist folder on this PC.',
  confirms: false,
  input: z.strictObject({
    folder: z.string().min(1).optional().describe(
      'Absolute path. First setup can use an empty folder or create it. A replacement must hold Punchlist records.',
    ),
  }),
  async run(store, { folder }) {
    const { place } = store.services;
    if (!place) return fail(notFound('The Punchlist folder is not available.'));
    if (folder !== undefined) {
      const result = await settled(() => place.use(folder));
      if (!result.ok) {
        if (result.error.kind !== 'invalid') return result;
        // biome-ignore lint/plugin: render-error allowance, area PR 9
        return fail({ ...result.error, message: `${result.error.message} Pass the path of a Punchlist folder.` });
      }
      if (result.value) return ok(result.value);
    }
    return place.get();
  },
});
