/**
 * What a chat completions reply that did not finish says, as errors that keep the provider's own words (decisions:
 * No error is thrown away): the `finish_reason`, the refusal text, the choice's `content_filter_results` and, when
 * the reply holds no choice, Azure's `prompt_filter_results`.
 */
import { SERVICE } from '../control';
import { namedJson, providerStopped } from './providerStopped';

/** a refusal or content filter: the reason word, the provider's refusal text and its detail objects, as sent */
export const declinedReply = (reason?: string, refusal?: string | null, details?: unknown) =>
  new Error(providerStopped(`${SERVICE} declined to answer this`, reason, { text: refusal, details }));

interface ChoiceShape {
  message?: { content?: unknown; refusal?: string | null };
  finish_reason?: string;
  content_filter_results?: unknown;
}

/** the reply's first choice; throws for no choice, a refusal or filter, and a reply cut off at the length limit */
export function chatChoice<C extends ChoiceShape>(
  reply: { choices?: C[]; prompt_filter_results?: unknown },
  cutOff: (text: string, reason: string) => Error,
): C {
  const choice = reply.choices?.[0];
  if (!choice) {
    const filtered = namedJson('prompt_filter_results', reply.prompt_filter_results);
    throw new Error(providerStopped(`${SERVICE} sent no answer`, filtered));
  }
  const finish = choice.finish_reason ? `finish_reason: ${choice.finish_reason}` : undefined;
  if (choice.message?.refusal || choice.finish_reason === 'content_filter') {
    // Azure: what filtered the reply (the choice) and what it found in the prompt, each under the provider's name
    const found = {
      content_filter_results: choice.content_filter_results,
      prompt_filter_results: reply.prompt_filter_results,
    };
    throw declinedReply(finish, choice.message?.refusal, found);
  }
  if (choice.finish_reason === 'length') {
    throw cutOff(typeof choice.message?.content === 'string' ? choice.message.content : '', finish ?? '');
  }
  return choice;
}
