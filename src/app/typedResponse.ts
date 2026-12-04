import type { Question } from '../domain/model';
import { fieldCheckpoints } from './draftCheckpointKeepers';
import { differsFromResponse } from './fieldDraftValue';

/** Text typed into a question's response box that still differs from the saved response. */
export function typedResponse(question: Question): boolean {
  return differsFromResponse(question, fieldCheckpoints().get(`${question.id}:response`)?.text);
}
