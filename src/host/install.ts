import path from 'node:path';
import { findSoffice } from '../backend/soffice';
import { placesFor, syncedFolders, teamFolders, type Places } from './platform';

/** Where the installer puts the LibreOffice copy it bundles, under the install home. */
const BUNDLED_LIBREOFFICE = 'runtime/libreoffice';

interface InstallOptions {
  appData: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
}

/** The platform, home, and paths for one Punchlist install. */
export interface Install {
  platform: NodeJS.Platform;
  home: string;
  preferencesPath: string;
  places(): Places;
  findTeamFolders(): Promise<string[]>;
  soffice(): string | null;
}

/** Resolve the install home and paths without reading saved settings. */
export function resolveInstall(options: InstallOptions): Install {
  const { appData, env = process.env, platform = process.platform, exists } = options;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const profile = platform === 'win32' && env.LOCALAPPDATA ? env.LOCALAPPDATA : appData;
  const home = env.PUNCHLIST_HOME || paths.join(profile, 'Punchlist');
  return {
    platform,
    home,
    preferencesPath: paths.join(home, 'preferences'),
    places: () => placesFor(home, env, exists),
    findTeamFolders: async () => teamFolders(await syncedFolders(platform), env),
    soffice: () => findSoffice({ platform, env, exists, bundledRoot: paths.join(home, BUNDLED_LIBREOFFICE) }),
  };
}
