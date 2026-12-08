import type { Readable } from 'node:stream';
import { errorChainText, fail, invalid, ok, type Result } from '../domain/result';
import type { TextSink } from './terminal';

type SecretInput = Readable & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };

const ENTER = ['\r', '\n'];
const BACKSPACE = ['\u007f', '\b'];
const CTRL_C = '\u0003';
const CTRL_D = '\u0004';

const required = (key: string): Result<string> =>
  key === '' ? fail(invalid('No key was given. Pipe the key in or type it at the prompt.')) : ok(key);

/** A prompt the person left (Ctrl-C, Ctrl-D, a closed terminal): typed, so it gets its own fix line. */
const canceled = (why: string): Result<string> => fail({ kind: 'invalid', message: why, reason: 'canceled' });

function readTerminal(input: SecretInput, output: TextSink, prompt: string): Promise<Result<string>> {
  output.write(prompt);
  input.setRawMode?.(true);
  input.resume();
  return new Promise((resolve) => {
    let key = '';
    const finish = (result: Result<string>) => {
      input.off('data', receive);
      input.off('end', ended);
      input.off('close', ended);
      input.off('error', broke);
      input.setRawMode?.(false);
      input.pause();
      output.write('\n');
      resolve(result);
    };
    const receive = (chunk: Buffer | string) => {
      for (const character of String(chunk)) {
        if (character === CTRL_C) return finish(canceled('Sign-in canceled'));
        // at a terminal prompt Ctrl-D is end of input only on an empty line
        if (character === CTRL_D) {
          if (key === '') return finish(canceled('Sign-in canceled'));
          continue;
        }
        if (ENTER.includes(character)) return finish(required(key));
        key = BACKSPACE.includes(character) ? key.slice(0, -1) : key + character;
      }
    };
    const ended = () => finish(canceled('Sign-in canceled: the terminal closed'));
    const broke = (error: Error) => finish(canceled(`Sign-in canceled: ${errorChainText(error)}`));
    input.on('data', receive);
    input.on('end', ended);
    input.on('close', ended);
    input.on('error', broke);
  });
}

async function readPiped(input: Readable): Promise<Result<string>> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk));
  return required(Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, ''));
}

/** Read a secret without echoing it: typed at a terminal prompt, or piped in when there is no terminal (#1739). */
export function readSecret(input: SecretInput, output: TextSink, prompt: string): Promise<Result<string>> {
  return input.isTTY ? readTerminal(input, output, prompt) : readPiped(input);
}
