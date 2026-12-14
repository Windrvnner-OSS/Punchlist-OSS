import { limitsOf } from './limits';

/** a model's room for a reply and for a request */
export type ModelLimits = { output: number; input: number };

/**
 * Each model's room for a reply and a request: the control file's, or less where the models list says the model allows
 * less (`max_tokens`, `max_input_tokens`). A model that is not listed gets the control file's.
 */
export function modelLimits(pick: (model: string) => string) {
  const listed = new Map<string, ModelLimits>();
  const forModel = (model: string): ModelLimits => listed.get(pick(model)) ?? limitsOf();
  const learn = (id: string, limits: ModelLimits) => void listed.set(id, limits);
  return { forModel, learn };
}
