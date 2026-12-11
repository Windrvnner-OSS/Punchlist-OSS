import { readFileSync, rmSync } from 'node:fs';
import { expected } from '../../../src/domain/errors';
import { noted } from '../../../src/ports/errorNotes';
import { type ProofHostHandoff, stopDetachedProofHost } from '../../processChild';

function readHandoff(file: string): ProofHostHandoff | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ProofHostHandoff;
  } catch (error) {
    expected(error, 'ENOENT');
    return undefined;
  }
}

async function finishProofHost(folder: string, file: string) {
  const handoff = readHandoff(file);
  if (handoff) await stopDetachedProofHost(handoff, `the proof host under ${folder}`);
  rmSync(folder, { recursive: true, force: true });
}

/** Pair the detached-host obligation with the fixture work, before a host can escape the launcher. */
export async function withDetachedProofHostCleanup<T>(folder: string, file: string, work: () => Promise<T>) {
  const outcome = await Promise.resolve().then(work).then(
    (value) => ({ ok: true, value }) as const,
    (error: unknown) => ({ ok: false, error }) as const,
  );
  try {
    await finishProofHost(folder, file);
  } catch (error) {
    if (outcome.ok) throw error;
    noted(error, `cleanup failed for the proof host under ${folder}`);
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
