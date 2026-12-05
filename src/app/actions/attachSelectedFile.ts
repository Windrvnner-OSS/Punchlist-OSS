import { z } from 'zod';
import { defineAction } from '../action';
import { openImportFile } from '../importFile';
import { selectedIntake, stageFirst } from '../intakeFile';

export const AttachSelectedFile = defineAction({
  name: 'AttachSelectedFile',
  description: 'Attach a selected file to a deal',
  confirms: false,
  input: z.strictObject({ dealId: z.string().min(1).describe('The id of a deal') }),
  async run(store, input) {
    const selected = selectedIntake(input);
    if (!selected) return stageFirst();
    const file = await openImportFile(store, selected);
    return file.ok ? store.services.docs.attach(input.dealId, file.value) : file;
  },
});
