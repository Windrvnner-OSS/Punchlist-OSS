import { fail, errorChainText, type Failure } from '../domain/result';
import { EXIT, render } from './output';
import { wantsJson } from './report';
import type { Terminal } from './terminal';

/** An exception nobody expected: one error with the real message and its causes, never a stack on the terminal. */
function reportUnexpected(terminal: Terminal, argv: string[], error: unknown): number {
  const failure: Failure = { kind: 'failed', message: `Unexpected error: ${errorChainText(error)}` };
  const json = wantsJson(argv);
  const { text, code } = render('', null, fail(failure), json ? 'json' : 'text');
  (json ? terminal.out : terminal.err).write(`${text}\n`);
  return code;
}

/**
 * Run the program and return its exit code. Nothing escapes unrendered, and a failed write of the result (a full
 * disk) is said once on stderr, because the command itself already ran. A closed stdout ends quietly with exit 0,
 * as ripgrep (`main.rs`) and gh (`ghcmd`, `ErrClosedPagerPipe`) do.
 */
export async function finishRun(terminal: Terminal, argv: string[], work: () => Promise<number>): Promise<number> {
  let code: number;
  try {
    code = await work();
  } catch (error) {
    code = reportUnexpected(terminal, argv, error);
  }
  const failure = await terminal.settle();
  if (failure?.stream !== 'stdout') return code;
  if (failure.closed) return EXIT.done;
  terminal.err.write(`Could not write the result to standard output: ${failure.message}. The command itself ran.\n`);
  await terminal.settle();
  return EXIT.failed;
}

/** Ctrl-C or a terminate signal: say so first, end the connection (the host treats that as the stop), then exit. */
export function interruptHandler(deps: {
  terminal: Terminal;
  close: () => Promise<unknown>;
  exit: (code: number) => void;
}): (signalNumber: number) => Promise<void> {
  return async (signalNumber) => {
    deps.terminal.err.write('Interrupted.\n');
    // no wait for the writes: a reader that stopped reading must not hold up the person's Ctrl-C
    // a connection that will not close cleanly must not keep the person's Ctrl-C from ending the program
    await deps.close().catch((error) => {
      deps.terminal.err.write(`Could not close the connection to the host: ${errorChainText(error)}\n`);
    });
    deps.exit(128 + signalNumber);
  };
}
