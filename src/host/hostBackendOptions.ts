import type { BackendOptions } from '../backend/compose';
import type { Converter } from '../backend/convert';
import type { TokenHolder } from '../backend/signInToken';
import { pcBackendOptions, type PcOptionSources, type PcPlaces } from '../desktop/pcBackendOptions';
import { hostModelOptions } from './hostModel';

export interface HostBackendInputs extends PcOptionSources {
  sharedPath: string;
  person: string | null;
  places: PcPlaces;
  holder: TokenHolder;
  convert?: Converter;
  /** Overrides this PC's name and user, for a host that stands in for another PC (the lifecycle tests). */
  label?: string;
  user?: () => string;
}

/**
 * What the CLI host gives the backend: what the desktop gives it about this PC (`pcBackendOptions`) and the model side
 * as the host signs in, with no window to sign in from (`hostModelOptions`).
 */
export function hostBackendOptions(inputs: HostBackendInputs): BackendOptions {
  const { sharedPath, person, places, holder, convert, label, user, ...sources } = inputs;
  return {
    sharedPath, localPath: places.localPath, workPath: places.workPath, person,
    ...pcBackendOptions(sharedPath, places, sources),
    ...(label === undefined ? {} : { label }),
    ...(user === undefined ? {} : { user }),
    ...hostModelOptions(holder, convert),
    convert,
  };
}
