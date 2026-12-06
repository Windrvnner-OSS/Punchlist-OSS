/** The failures this PC has kept, with what the service itself said (needs `debug.failureLog` on). */
import { z } from 'zod';
import { defineAction } from '../action';
import { readFailures } from '../failureLog';

export const ListFailures = defineAction({
  name: 'ListFailures',
  description: 'List the failures kept on this PC with what the service said, oldest first. Empty unless ' +
    'debug.failureLog is on in the control file',
  confirms: false,
  input: z.object({}),
  async run(store) {
    return { ok: true, value: readFailures(store.services.local) };
  },
});
