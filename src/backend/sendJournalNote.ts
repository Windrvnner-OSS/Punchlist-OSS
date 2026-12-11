import { expected } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { SaveNotConfirmed } from './streamDelivery';

/** The receipt can recover separately and must never replace the model store's send outcome. */
export function keepSendJournalNote(write: () => void): void {
  try {
    write();
  } catch (error) {
    if (error instanceof SaveNotConfirmed) expected(error, SaveNotConfirmed);
    else noted(error, 'Recording the document send');
  }
}
