import os from 'node:os';
import type { BackendOptions } from '../backend/compose';
import { control, type Control } from '../control';
import { inTouchWith, machineIdentity } from './host';
import { localMeaning, type MeaningFolders } from './meaningWorkerClient';

type SpawnWorker = NonNullable<Parameters<typeof localMeaning>[3]>;

/** Where this PC keeps its own files; the shared folder is passed apart, as it can change. */
export interface PcPlaces { localPath: string; workPath: string }

/** The parts of the control file's search settings that decide the meaning engine. */
type SearchSettings = Pick<Control['search'], 'meaningSearch' | 'meaningModel'>;

export interface PcOptionSources {
  /** where the meaning models and worker are */
  meaning: MeaningFolders;
  search?: SearchSettings;
  /** a seam for tests: how the meaning worker is started */
  spawn?: SpawnWorker;
}

/**
 * What every program that composes the backend tells it about this PC: its name, the person, the machine, whether
 * the shared folder is in touch, and the meaning engine. The desktop and the CLI host both use this, so that the
 * CLI is the app and the two cannot drift apart again.
 */
export function pcBackendOptions(
  sharedPath: string, places: PcPlaces, sources: PcOptionSources,
): Pick<BackendOptions, 'label' | 'user' | 'machine' | 'inTouch' | 'meaning'> {
  const machine = machineIdentity();
  return {
    label: os.hostname(),
    user: () => os.userInfo().username,
    machine: machine ? () => machine : undefined,
    inTouch: inTouchWith(sharedPath),
    meaning: localMeaning(places.localPath, sources.meaning, sources.search ?? control.search, sources.spawn),
  };
}
