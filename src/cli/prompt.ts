import type { Key } from 'node:readline';
import { PassThrough, type Readable, Writable } from 'node:stream';
import { read } from 'read';
import { chained } from '../domain/errors';
import { errorText, fail, invalid, ok, type Result } from '../domain/result';
import type { TextSink } from './terminal';

/** Where the prompt goes; a sink that reports delivery lets a prompt nobody saw be canceled. */
type PromptSink = TextSink & { delivered?: () => Promise<boolean> };

type SecretInput = Readable & { isTTY?: boolean; isRaw?: boolean; setRawMode?: (raw: boolean) => unknown };

const required = (key: string): Result<string> =>
  key === '' ? fail(invalid('No key was given. Pipe the key in or type it at the prompt.')) : ok(key);

/** A prompt the person left (Ctrl-C, Ctrl-D, a closed terminal): typed, so it gets its own fix line. */
const canceled = (why: string): Result<string> => fail({ kind: 'invalid', message: why, reason: 'canceled' });

const terminalErrors = new WeakMap<SecretInput, (error: Error) => void>();

/** Keep reporting TTY errors after raw mode is restored, without accumulating listeners on repeat prompts. */
function watchTerminal(input: SecretInput, report: (error: Error) => void): void {
  const previous = terminalErrors.get(input);
  if (previous) input.off('error', previous);
  terminalErrors.set(input, report);
  input.on('error', report);
}

/** Keep the hidden prompt in the foreground so the shell cannot echo the rest of a secret. */
function keepPromptForeground(_text: string | undefined, key: Key): void {
  if (key.ctrl && key.name === 'z') key.name = undefined;
}

async function readEdited(input: SecretInput): Promise<Result<string>> {
  let closed!: () => void;
  const noLine = new Promise<Result<string>>((resolve) => {
    // readline also closes just before read resolves an entered line. Let that answer settle first.
    closed = () => setImmediate(() => resolve(canceled('Sign-in canceled')));
  });
  // read leaves its promise pending when readline closes without a line (Ctrl-D).
  const editor = Object.assign(new PassThrough(), {
    setRawMode(raw: boolean) {
      if (raw) return;
      editor.destroy();
      closed();
    },
  });
  // The delivery sink receives only the label and newline, never readline's output.
  const discard = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const answer = read({ input: editor, output: discard, terminal: true, silent: true }).then(required);
  editor.prependListener('keypress', keepPromptForeground);
  const failed = (error: Error) => {
    if (!editor.destroyed) editor.emit('error', error);
  };
  const ended = () => failed(new Error('the terminal closed'));
  input.on('error', failed);
  input.once('end', ended);
  input.once('close', ended);
  input.pipe(editor, { end: false });
  try {
    return await Promise.race([answer, noLine]);
  } finally {
    input.unpipe(editor);
    editor.off('keypress', keepPromptForeground);
    input.off('error', failed);
    input.off('end', ended);
    input.off('close', ended);
  }
}

async function readTerminal(input: SecretInput, output: PromptSink, prompt: string): Promise<Result<string>> {
  const wasRaw = input.isRaw ?? false;
  let changedRaw = false;
  let restoring = false;
  let early: Error | undefined;
  const broke = (error: Error) => {
    if (restoring || early) output.write(`Terminal error: ${errorText(error)}\n`);
    else early = error;
  };
  watchTerminal(input, broke);
  try {
    // Disable echo before showing the prompt, including while delivery is being confirmed.
    input.setRawMode?.(true);
    changedRaw = true;
    if (!early) output.write(prompt);
    const shown = !early && await output.delivered?.();
    const failed = early ?? input.errored;
    if (failed) throw failed;
    if (shown === false) return canceled('Sign-in canceled: the prompt could not be shown');
    if (input.readableEnded || input.destroyed) return canceled('Sign-in canceled: the terminal closed');
    try {
      const answer = await readEdited(input);
      if (early) throw early;
      return answer;
    } finally {
      output.write('\n');
    }
  } catch (error) {
    return canceled(errorText(chained('Sign-in canceled', error)));
  } finally {
    restoring = true;
    try {
      if (changedRaw) input.setRawMode?.(wasRaw);
    } catch (error) {
      output.write(`${errorText(chained('Terminal error restoring raw mode', error))}\n`);
    }
  }
}

async function readPiped(input: Readable): Promise<Result<string>> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk));
  return required(Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, ''));
}

/** Read a secret without echoing it: typed at a terminal prompt, or piped in when there is no terminal (#1739). */
export function readSecret(input: SecretInput, output: PromptSink, prompt: string): Promise<Result<string>> {
  return input.isTTY ? readTerminal(input, output, prompt) : readPiped(input);
}
