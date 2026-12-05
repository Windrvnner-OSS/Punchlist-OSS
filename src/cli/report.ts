import type { Writable } from 'node:stream';
import type { ActionOutcome } from '../app/dispatchCatalog';
import { fail, invalid, type Result } from '../domain/result';
import { EXIT, render, type DealLabel, type Format, type RenderOptions } from './output';

/** Whether the person asked for JSON, read before the arguments are understood so that even a mistake answers in it. */
export function wantsJson(argv: string[]): boolean {
  const at = argv.indexOf('--format');
  const next = at >= 0 && argv[at + 1] === 'json';
  return next || argv.includes('--format=json');
}

export interface Reporter {
  format: Format;
  /** Print a result and return its exit code. */
  show(command: string, label: DealLabel | null, outcome: Result<ActionOutcome>, options?: RenderOptions): number;
  /** Print a command used wrongly and return exit code 2. */
  usage(command: string, message: string): number;
}

/** One path for every result and every refusal: results and JSON go to stdout, text refusals to stderr. */
export function reporter(io: { stdout: Writable; stderr: Writable }, format: Format): Reporter {
  const show: Reporter['show'] = (command, label, outcome, options) => {
    const { text, code } = render(command, label, outcome, format, options);
    (outcome.ok || format === 'json' ? io.stdout : io.stderr).write(`${text}\n`);
    return code;
  };
  return {
    format,
    show,
    usage: (command, message) => show(command, null, fail(invalid(message)), {
      code: EXIT.usage, fix: 'Run `punchlist --help` for the commands and `punchlist <command> --help` for one.',
    }),
  };
}
