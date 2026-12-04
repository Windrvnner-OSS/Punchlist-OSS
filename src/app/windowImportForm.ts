import { z } from 'zod';
import { fail, notFound, ok } from '../domain/result';

// #1739: The window receives a projection and an opaque form ID. The catalog keeps the workers.
export class WindowImportForm<View> {
  readonly id = crypto.randomUUID();
  private listeners = new Set<() => void>();
  private snapshot: { view: View; version: number };

  constructor(view: View) {
    this.snapshot = { view, version: 0 };
  }

  get current() {
    return this.snapshot;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  publish(view: View) {
    this.snapshot = { view, version: this.snapshot.version + 1 };
    for (const listener of this.listeners) listener();
  }
}

export type ImportFormView<View> = Pick<WindowImportForm<View>, 'id' | 'current' | 'subscribe'>;

export const importFileInput = z.custom<File>((file) => typeof File !== 'undefined' && file instanceof File);
export const importChanged = () => fail(notFound('The import changed. Use the current preview.'));
export const importUpdated = () => ok({ kind: 'action', data: null } as const);
