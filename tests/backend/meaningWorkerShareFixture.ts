import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { chained } from '../../src/domain/errors';

const standIn = `
  import { appendFileSync } from 'node:fs';
  import { parentPort, workerData } from 'node:worker_threads';
  export const env = {};
  function encode(text) {
    if (workerData.passages && text.startsWith('The signed credit agreement')) {
      appendFileSync(workerData.passages, text + '\\n');
    }
    return [101, 1, 102];
  }
  export const AutoTokenizer = {
    from_pretrained: async () => ({ encode, pad_token_id: 0 }),
  };
  export class Tensor {
    constructor(_type, data, dims) {
      this.data = data;
      this.dims = dims;
    }
  }
  export const AutoModel = {
    async from_pretrained() {
      const model = ({ input_ids }) => {
        const [count, width] = input_ids.dims;
        const data = new Float32Array(count * width * 384);
        for (let offset = 0; offset < data.length; offset += 384) data[offset] = 1;
        return { last_hidden_state: new Tensor('float32', data, [count, width, 384]) };
      };
      model.dispose = async () => {};
      return model;
    },
  };
`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@huggingface/transformers') {
      return { url: 'data:text/javascript,' + encodeURIComponent(standIn), shortCircuit: true };
    }
    return next(specifier, context);
  },
});

function fault(operation: string, code?: string): Error {
  const cause = Object.assign(new Error(`${operation} disk failure`), { code });
  return chained(`${operation} fault`, cause);
}

const { faultAt, modelPath, sharedPath, workerPath, listings } = workerData;
const originalOpen = fs.openSync;
const originalReadFile = fs.readFileSync;
const originalClose = fs.closeSync;
const originalRead = fs.readSync;
const originalLink = fs.linkSync;
const originalList = fs.readdirSync;
fs.readdirSync = ((folder: fs.PathLike, ...args: unknown[]) => {
  if (listings && folder === sharedPath) fs.appendFileSync(listings, 'list\n');
  return Reflect.apply(originalList, fs, [folder, ...args]);
}) as typeof fs.readdirSync;
let packReads = 0;
let packFd: number | undefined;
fs.openSync = (file, flags, mode) => {
  const pack = typeof file === 'string' && path.dirname(file) === sharedPath && file.endsWith('.bin');
  if (pack && faultAt === 'read') throw fault('read');
  const fd = originalOpen(file, flags, mode);
  if (pack && faultAt === 'adopt' && ++packReads === 2) packFd = fd;
  return fd;
};
fs.readFileSync = ((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
  if (faultAt === 'setup' && file === path.join(modelPath, 'SHA256SUMS')) throw fault('setup');
  return Reflect.apply(originalReadFile, fs, [file, ...args]);
}) as typeof fs.readFileSync;
fs.readSync = ((fd: number, ...args: unknown[]) => {
  if (fd === packFd) throw fault('adopt');
  return Reflect.apply(originalRead, fs, [fd, ...args]);
}) as typeof fs.readSync;
fs.closeSync = (fd) => {
  originalClose(fd);
  if (fd !== packFd) return;
  packFd = undefined;
  throw fault('cleanup');
};
fs.linkSync = (source, target) => {
  if (faultAt === 'publish' && path.dirname(String(target)) === sharedPath) throw fault('publish', 'EEXIST');
  originalLink(source, target);
};

// Register before the request handler so the worker exits with adoption still pending.
if (workerData.stopOnAdopt) {
  parentPort!.on('message', ({ request }) => {
    if (request.kind === 'adopt') process.exit(1);
  });
}

await import(pathToFileURL(workerPath).href);
