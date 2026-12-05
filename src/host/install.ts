import path from 'node:path';
import { findSoffice, placesFor, syncedFolders, teamFolders, type Places } from '../desktop/host';

export interface InstallOptions {
  appData: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  resources?: string;
  exists?: (path: string) => boolean;
}

/** The platform, home, and paths for one Punchlist install. */
export interface Install {
  platform: NodeJS.Platform;
  home: string;
  windowPath: string;
  places(): Places;
  findTeamFolders(): Promise<string[]>;
  soffice(): string | null;
}

/** Resolve the install home and paths without reading saved settings. */
export function resolveInstall(options: InstallOptions): Install {
  const { appData, env = process.env, platform = process.platform, resources, exists } = options;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const profile = platform === 'win32' && env.LOCALAPPDATA ? env.LOCALAPPDATA : appData;
  const home = env.PUNCHLIST_HOME || paths.join(profile, 'Punchlist');
  return {
    platform,
    home,
    windowPath: paths.join(home, 'window'),
    places: () => placesFor(home, env, exists),
    findTeamFolders: async () => teamFolders(await syncedFolders(platform), env),
    soffice: () => findSoffice(resources, platform, exists),
  };
}
