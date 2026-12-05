import { z } from 'zod';
import { byName } from '../../domain/order';
import { fail, invalid, ok } from '../../domain/result';
import { defineAction } from '../action';
import { savePreferenceChange } from '../localSettings';
import { preferredModel } from '../preferredModel';
import type { State } from '../state';

function modelStatus({ models, prefs, sessionDefaultModel }: State) {
  return {
    default: sessionDefaultModel,
    using: preferredModel(prefs, models, sessionDefaultModel),
    models: models.map(({ id, name }) => ({ id, name })).sort((a, b) => byName(a.name, b.name)),
  };
}

export const Model = defineAction({
  name: 'Model',
  description: 'List models or set the preferred model on this PC. Example: { "model": "standard" }.',
  confirms: false,
  input: z.strictObject({
    model: z.string().min(1).optional().describe('The exact ID of the model to use on this PC'),
  }),
  async run(store, { model }) {
    if (model !== undefined) {
      const { models } = modelStatus(store.get());
      if (!models.some(({ id }) => id === model)) {
        return fail(invalid(`Unknown model ID. Valid IDs: ${models.map(({ id }) => id).join(', ')}.`));
      }
      const saved = savePreferenceChange(store, { model });
      if (!saved.ok) return saved;
    }
    return ok(modelStatus(store.get()));
  },
});
