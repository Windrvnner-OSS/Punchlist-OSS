import type { Readable } from 'node:stream';
import { fail, invalid, ok, type Result } from '../domain/result';
import type { TextSink } from './terminal';

type SecretInput = Readable & { isTTY?: boolean; setRawMode?: (raw: boolean) => unknown };

const ENTER = ['\r', '\n'];
const BACKSPACE = ['\u007f', '\b'];
const CTRL_C = '\u0003';

const required = (key: string): Result<string> =>
  key === '' ? fail(invalid('No key was given. Pipe the key in or type it at the prompt.')) : ok(key);

function readTerminal(input: SecretInput, output: TextSink, prompt: string): Promise<Result<string>> {
  output.write(prompt);
  input.setRawMode?.(true);
  input.resume();
  return new Promise((resolve) => {
    let key = '';
    const finish = (result: Result<string>) => {
      input.off('data', receive);
      input.setRawMode?.(false);
      input.pause();
      output.write('\n');
      resolve(result);
    };
    const receive = (chunk: Buffer | string) => {
      for (const character of String(chunk)) {
        if (character === CTRL_C) return finish(fail(invalid('Sign-in canceled')));
        if (ENTER.includes(character)) return finish(required(key));
        key = BACKSPACE.includes(character) ? key.slice(0, -1) : key + character;
      }
    };
    input.on('data', receive);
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
