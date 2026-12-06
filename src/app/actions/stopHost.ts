import { z } from 'zod';
import { unavailable } from '../../domain/result';
import { defineAction } from '../action';

const outcome = z.object({ host: z.enum(['notRunning', 'alreadyStopping', 'stopped', 'restarted']) });

export const StopHost = defineAction({
  name: 'StopHost',
  description: 'Stop the local host after its work is saved. Example: {}.',
  confirms: false,
  input: z.strictObject({
    restart: z.boolean().optional().describe('Start the host from this build after it stops'),
  }),
  output: outcome,
  // The CLI uses the socket lifecycle method; a folder runtime cannot drain from its own catalog request.
  async run() {
    return unavailable('Use `punchlist stop host` on this PC.');
  },
});

export type HostStopOutcome = z.infer<typeof outcome>;
