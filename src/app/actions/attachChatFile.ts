import { samePerson } from '../../domain/names';
import { fail, failureParts, rejected } from '../../domain/result';
import { carryPublishedUpload } from '../attachments';
import { defineAction } from '../action';
import { filesDealOf, scopeValid } from '../conversationScope';
import { openImportFile } from '../importFile';
import { selectedIntake, stageFirst } from '../intakeFile';
import { settled } from '../settled';
import { chatScopeInput, chatSignIn, scopeFor, scopeRefusal } from './chat';

export const AttachChatFile = defineAction({
  name: 'AttachChatFile',
  description: 'Attach a staged chat file. Make one call per file and pass the results to ask.',
  confirms: false,
  input: chatScopeInput,
  async run(store, input) {
    const selected = selectedIntake(input);
    if (!selected) return stageFirst();
    const actor = store.get().user?.name;
    const writable = () => !store.quiescing && samePerson(store.get().user?.name, actor) && !store.readOnly();
    if (!actor || !writable()) return fail(chatSignIn('Sign in to attach a chat file'));
    const refused = scopeRefusal(input);
    if (refused) return fail(refused);
    const scope = await scopeFor(store, input);
    if (!scope.ok) return scope;
    const context = `Couldn’t attach ${selected.name}`;
    const file = await openImportFile(store, selected, context);
    if (!file.ok) return file;
    if (!writable()) return fail(chatSignIn('Sign-in changed'));
    const state = store.get();
    const dealId = filesDealOf(state, scope.value);
    if (!dealId || scopeValid(state, scope.value) !== true) {
      return fail(rejected(`${context} because this conversation is unavailable`));
    }
    const result = await settled(() => store.services.docs.attach(dealId, file.value, { requireReadable: true }));
    if (!result.ok) {
      const { message } = failureParts(result.error);
      return fail({ ...result.error, message: `${context}: ${message}` });
    }
    carryPublishedUpload(store, dealId);
    store.touchCached();
    return result;
  },
});
