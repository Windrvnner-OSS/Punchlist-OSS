import { PROVIDER } from '../control';
import type { ActionOutcome } from '../app/dispatchCatalog';
import { fail, invalid, type Failure, type Result } from '../domain/result';
import type { TextSink } from './terminal';
import { warningLines } from './warnings';
import { EXIT, render, type DealLabel, type Format, type RenderOptions } from './output';

/** Whether the person asked for JSON, read before the arguments are understood so that even a mistake answers in it. */
export function wantsJson(argv: string[]): boolean {
  const stop = argv.indexOf('--');
  const typed = stop < 0 ? argv : argv.slice(0, stop);
  const named = typed.flatMap((token, at) => {
    if (token === '--format') return [typed[at + 1]];
    return token.startsWith('--format=') ? [token.slice('--format='.length)] : [];
  });
  return named.at(-1) === 'json';
}

/** The help to read after a usage mistake: the command's own page when one was named. */
const usageFix = (command: string) => command === ''
  ? 'Run `punchlist --help` for the commands.'
  : `Run \`punchlist ${command} --help\` for its flags, or \`punchlist --help\` for the commands.`;

export interface Reporter {
  format: Format;
  signInWait(): void;
  /** Print a result and return its exit code. */
  show(command: string, label: DealLabel | null, outcome: Result<ActionOutcome>, options?: RenderOptions): number;
  /** Print a command used wrongly and return exit code 2. */
  usage(command: string, error: string | Failure): number;
  /** Print a failure while preparing input, treating invalid input as incorrect usage. */
  inputFailure(command: string, label: DealLabel | null, error: Failure): number;
}

/** One path for every result and every refusal: results and JSON go to stdout, text refusals to stderr. */
export function reporter(io: { stdout: TextSink; stderr: TextSink }, format: Format): Reporter {
  const show: Reporter['show'] = (command, label, outcome, options) => {
    const { text, code } = render(command, label, outcome, format, options);
    (outcome.ok || format === 'json' ? io.stdout : io.stderr).write(`${text}\n`);
    if (outcome.ok && format === 'text' && outcome.value.kind === 'action') {
      for (const line of warningLines(outcome.value.data)) io.stderr.write(`${line}\n`);
    }
    return code;
  };
  const usage: Reporter['usage'] = (command, error) => {
    const failure = typeof error === 'string' ? invalid(error) : error;
    return show(command, null, fail(failure), { code: EXIT.usage, fix: usageFix(command) });
  };
  return {
    format,
    signInWait() {
      io.stderr.write(`Waiting for ${PROVIDER} sign-in. Run punchlist login in another terminal or press Ctrl-C.\n`);
    },
    show,
    usage,
    inputFailure: (command, label, error) => error.kind === 'invalid'
      ? usage(command, error)
      : show(command, label, fail(error)),
  };
}
