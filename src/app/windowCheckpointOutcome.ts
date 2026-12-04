import { z } from 'zod';
import { ok } from '../domain/result';
import { flushKeptDrafts } from './keptText';

export const durableInput = { durable: z.boolean().optional() };

// #1739: Ordinary editing leaves the write to the keeper's delay or the window close.
export function checkpointOutcome<T>(durable: boolean | undefined, data: T) {
  if (durable) {
    const saved = flushKeptDrafts('result');
    if (!saved.ok) return saved;
  }
  return ok({ kind: 'action' as const, data });
}
