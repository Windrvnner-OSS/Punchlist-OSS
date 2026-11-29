import { TEXT_MAX } from '../domain/importExport';

/** Replacing a selection frees the space its stored text occupied. */
export function citedRoom(text: string, selected: string): number {
  return Math.max(0, TEXT_MAX - text.length + selected.length);
}
