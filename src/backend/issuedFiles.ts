/**
 * The files one job was given by the store keeper, each with the key it is stored under and where its bytes come from
 * (#411). When the service refuses a call because it no longer holds one of them, the job's own record says what to
 * upload again, whoever took the file out and whatever id it has been through since. The record lives and ends with
 * the job (`withCallRun`); nothing about it is kept across jobs or saved.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { withSource, type SourceRecord } from './sourceRecord';

export interface Issued { key: string; sources: SourceRecord[] }

const jobFiles = new AsyncLocalStorage<Map<string, Issued>>();

/** Run `go` with a record of its own, and with none of the enclosing job's. */
export const inJobFiles = <T>(go: () => T): T => jobFiles.run(new Map(), go);

/** Note a file given to the running job; outside a job nothing is noted. */
export function noteIssued(fileId: string, key: string, sources: readonly SourceRecord[]): void {
  const files = jobFiles.getStore();
  if (!files) return;
  const held = files.get(fileId)?.sources;
  files.set(fileId, { key, sources: sources.reduce((all, source) => withSource(all, source), held ?? []) });
}

export const issuedFile = (fileId: string): Issued | undefined => jobFiles.getStore()?.get(fileId);

/** every file id the running job was given, for a kept conversation's turns that send no files (#411) */
export const issuedIds = (): string[] => [...(jobFiles.getStore()?.keys() ?? [])];
