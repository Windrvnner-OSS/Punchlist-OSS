import os from 'node:os';
import path from 'node:path';
import { APP_VERSION } from '../app/appVersion';
import { describeCatalog } from '../app/catalog';
import { TYPED_NAMES } from '../app/typedNames';
import { control } from '../control';
import { ok } from '../domain/result';
import { connectOrStart, type HostConnection } from '../host/connect';
import { resolveInstall } from '../host/install';
import { run } from './main';
import { EXIT } from './output';
import { POSITIONALS } from './positionals';
import { stopHost } from './stopHost';

/** The executable: connects to the host on this PC and runs one command (#1739). */
async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === '--version') {
    process.stdout.write(`${APP_VERSION}\n`);
    return EXIT.done;
  }
  const appData = process.env.APPDATA ?? path.join(os.homedir(), '.config');
  const install = resolveInstall({ appData });
  let connection: HostConnection | undefined;
  try {
    return await run({
      argv,
      home: install.home,
      pageSize: control.limits.searchPage,
      rows: TYPED_NAMES,
      descriptions: describeCatalog(),
      positionals: POSITIONALS,
      io: { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
      stopHost: (restart) => stopHost(install, restart),
      async connect(reportPause) {
        const result = await connectOrStart(install, reportPause);
        if (!result.ok) return result;
        connection = result.value;
        return ok(result.value.catalog);
      },
    });
  } finally {
    await connection?.close();
  }
}

process.exitCode = await main();
