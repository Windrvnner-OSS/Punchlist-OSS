import { z } from 'zod';

export const RECOVERY_SCHEMA = 1;
const saveStem = 'pending-save(?:-[a-f0-9]{64})?\\.[A-Za-z0-9_-]+';
const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
export const recoveryInput = new RegExp(`^(${saveStem})\\.(\\d+)-${uuid}\\.sealed$`);

const State = z.object({
  binding: z.string(),
  schema: z.literal(RECOVERY_SCHEMA),
  input: z.string().optional(),
  retiredDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  target: z.string(),
  status: z.enum(['draft', 'pending', 'unpublished', 'stopped-short', 'needs-flush', 'committed', 'refused']),
  cause: z.string().optional(),
  proof: z.string().optional(),
  unflushedTargets: z.array(z.string()).optional(),
  shortLength: z.number().int().nonnegative().optional(),
});
export type RecoveryState = z.infer<typeof State>;

export function parseRecoveryState(stem: string, text: string): RecoveryState {
  const state = State.parse(JSON.parse(text));
  if (state.input === undefined) {
    if (state.status !== 'committed' || state.retiredDigest === undefined) {
      throw new Error('Recovery input reference is missing');
    }
  } else if (state.retiredDigest !== undefined || recoveryInput.exec(state.input)?.[1] !== stem) {
    throw new Error('Invalid recovery input reference');
  }
  return state;
}
