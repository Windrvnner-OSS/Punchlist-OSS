import { z } from 'zod';
import { fail, notFound, ok } from '../../domain/result';
import { defineAction } from '../action';
import { replaceWindowFolder } from '../folderReplacement';

export const TeamFolder = defineAction({
  name: 'TeamFolder',
  description: 'Read or switch the Punchlist folder on this PC. Example: {}.',
  confirms: false,
  input: z.strictObject({
    folder: z.string().min(1).optional().describe('The absolute path of an existing Punchlist folder'),
  }),
  async run(store, { folder }) {
    const { place } = store.services;
    if (!place) return fail(notFound('The Punchlist folder is not available.'));
    if (folder !== undefined) {
      const result = await replaceWindowFolder(store, () => place.use(folder));
      if (!result.ok) {
        if (result.error.kind !== 'invalid') return result;
        return fail({ ...result.error, message: `${result.error.message} Pass the path of a Punchlist folder.` });
      }
      if (result.value) return ok(result.value);
    }
    return place.get();
  },
});
