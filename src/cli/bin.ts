import os from 'node:os';
import path from 'node:path';
import { APP_VERSION } from '../app/appVersion';
import { describeCatalog } from '../app/catalog';
import { TYPED_NAMES } from '../app/typedNames';
import { control } from '../control';
import { ok } from '../domain/result';
import { connectOrStart, type HostConnection } from '../host/connect';
import { resolveInstall } from '../host/install';
import { finishRun, interruptHandler } from './entry';
import { asksVersion } from './argv';
import { run } from './main';
import { EXIT } from './output';
import { POSITIONALS } from './positionals';
import { stopHost } from './stopHost';
import { ownTerminal, type Terminal } from './terminal';

/** The executable: connects to the host on this PC and runs one command (#1739). */
async function main(terminal: Terminal, argv: string[], held: { connection?: HostConnection }): Promise<number> {
  if (asksVersion(argv)) {
    terminal.out.write(`${APP_VERSION}\n`);
    return EXIT.done;
  }
  const appData = process.env.APPDATA ?? path.join(os.homedir(), '.config');
  const install = resolveInstall({ appData });
  try {
    return await run({
      argv,
      home: install.home,
      pageSize: control.limits.searchPage,
      rows: TYPED_NAMES,
      descriptions: describeCatalog(),
      positionals: POSITIONALS,
      io: { stdin: process.stdin, stdout: terminal.out, stderr: terminal.err },
      stopHost: (restart) => stopHost(install, restart),
      async connect(reportPause) {
        const result = await connectOrStart(install, reportPause);
        if (!result.ok) return result;
        held.connection = result.value;
        return ok(result.value.catalog);
      },
    });
  } finally {
    await held.connection?.close();
  }
}

const terminal = ownTerminal({ stdout: process.stdout, stderr: process.stderr });
const argv = process.argv.slice(2);
const held: { connection?: HostConnection } = {};
const interrupted = interruptHandler({
  terminal,
  close: async () => held.connection?.close(),
  exit: (code) => process.exit(code),
});
// Ctrl-C and terminate: the first one says so and leaves cleanly; a second one gets Node's default.
process.once('SIGINT', () => void interrupted(2));
process.once('SIGTERM', () => void interrupted(15));
process.exitCode = await finishRun(terminal, argv, () => main(terminal, argv, held));
