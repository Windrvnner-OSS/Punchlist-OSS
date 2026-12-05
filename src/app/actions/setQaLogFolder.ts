import { z } from 'zod';
import { fail, rejected } from '../../domain/result';
import { qaLogPlace } from '../../domain/qaLogPath';
import { defineAction } from '../action';
import { MoveQaLogFolder, qaLogFolderInput } from '../commands/qaLogs';
import { logOf, startLog } from '../qaLog';
import { loadedDeal } from './loadedDeal';

export const SetQaLogFolder = defineAction({
  name: 'SetQaLogFolder',
  description: 'Create or relocate the deal’s Q&A log. For example, log --folder C:\\Deal\\Questions.',
  confirms: false,
  output: z.object({ opId: z.string(), unchanged: z.boolean().optional() }),
  input: qaLogFolderInput.partial({ name: true }),
  async run(store, { dealId, name, folder }) {
    if (/^[a-z]:$/i.test(folder) || !qaLogPlace(folder + '/log.xlsx')) {
      return fail(rejected('Give the full path of the Q&A log folder'));
    }
    const ready = await loadedDeal(store, dealId);
    if (!ready.ok) return ready;
    const log = logOf(store, dealId);
    return log
      ? store.dispatch(MoveQaLogFolder, { dealId, name: name ?? log.name, folder })
      : startLog(store, dealId, folder);
  },
});
