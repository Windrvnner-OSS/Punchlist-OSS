// @vitest-environment node
import * as fs from 'node:fs/promises';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { localMeaningEncoder } from '../../src/backend/meaningEncoder';
import { MEANING_BATCH_TOKENS } from '../../src/backend/meaningModels';
import { errorText } from '../../src/domain/result';

vi.mock('node:fs/promises', { spy: true });

vi.mock('node:fs/promises', async (importOriginal) => {
  const files = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...files,
    async access(file: string, mode?: number) {
      if (file.endsWith(path.join('missing', 'small', 'tokenizer.json'))) {
        throw Object.assign(new Error(`ENOENT: inaccessible tokenizer: ${file}`), { code: 'ENOENT', path: file });
      }
      await files.access(file, mode);
    },
  };
});

const runtime = vi.hoisted(() => ({
  env: { allowRemoteModels: true, useFSCache: true },
  load: vi.fn(),
  tokenize: vi.fn(),
  run: vi.fn(),
  dispose: vi.fn(),
}));
vi.mock('@huggingface/transformers', () => ({
  env: runtime.env,
  AutoTokenizer: { from_pretrained: async () => ({ encode: runtime.tokenize, pad_token_id: 0 }) },
  AutoModel: { from_pretrained: runtime.load },
  Tensor: class {
    constructor(readonly type: string, readonly data: BigInt64Array, readonly dims: number[]) {}
  },
}));

let root: string;
const fileNames = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx'];
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'meaning-encoder-'));
  for (const model of ['small', 'medium']) {
    await mkdir(path.join(root, model, 'onnx'), { recursive: true });
    await Promise.all(fileNames.map((file) => writeFile(path.join(root, model, file), 'fixture')));
  }
  runtime.tokenize.mockImplementation((text: string, options?: { add_special_tokens?: boolean }) => {
    const ids = text.trim().split(/\s+/).filter(Boolean).map((word) => Number(word) || word.length + 10);
    return options?.add_special_tokens === false ? ids : [101, ...ids, 102];
  });
  runtime.load.mockImplementation(async (folder: string) => {
    const dimensions = folder.endsWith('small') ? 384 : 768;
    const run = (inputs: HiddenInput) => standInHidden(inputs, dimensions);
    return Object.assign(run, { dispose: runtime.dispose });
  });
});
afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

type HiddenInput = { input_ids: { dims: number[] } };

function standInHidden(inputs: HiddenInput, dimensions: number) {
  runtime.run(inputs);
  const [rows, width] = inputs.input_ids.dims;
  const data = new Float32Array(rows * width * dimensions);
  for (let row = 0; row < rows; row++) {
    const start = row * width * dimensions;
    data[start] = 3;
    for (let token = 1; token < width; token++) data[start + token * dimensions + 1] = 4;
  }
  return { last_hidden_state: { data, dims: [rows, width, dimensions] } };
}

test('loads offline q8 CPU models and applies CLS and masked mean pooling', async () => {
  const encoder = localMeaningEncoder(root);
  const small = await encoder.encode('small', 'query', ['credit agreement']);
  expect(runtime.tokenize).toHaveBeenCalledWith(
    'Represent this sentence for searching relevant passages: credit agreement',
  );
  expect(small).toHaveLength(384);
  expect(small[0]).toBe(1);
  expect(small[1]).toBe(0);
  await encoder.encode('small', 'passage', ['credit agreement']);
  expect(runtime.tokenize).toHaveBeenCalledWith('credit agreement');
  const medium = await encoder.encode('medium', 'passage', ['123', '123 124 125']);
  expect(runtime.tokenize).toHaveBeenCalledWith('passage: 123');
  expect(runtime.load).toHaveBeenLastCalledWith(path.join(root, 'medium'), {
    device: 'cpu', dtype: 'q8', local_files_only: true,
  });
  expect(runtime.env).toMatchObject({ allowRemoteModels: false, useFSCache: false });
  expect(medium).toHaveLength(2 * 768);
  expect(medium[0]).toBeCloseTo(3 / Math.hypot(3, 12));
  expect(medium[1]).toBeCloseTo(12 / Math.hypot(3, 12));
  expect(Array.from(runtime.run.mock.lastCall?.[0].attention_mask.data, Number)).toEqual([
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0,
  ]); // the longer row runs first
  await encoder.dispose();
  expect(runtime.dispose).toHaveBeenCalledTimes(2);
});

test.each(['passage', 'query'] as const)('preserves every overlong %s token in order', async (kind) => {
  const encoder = localMeaningEncoder(root);
  runtime.run.mockClear();
  const content = Array.from({ length: 1100 }, (_, index) => index + 200);
  content.push(98_765);
  const vectors = await encoder.encode('medium', kind, [content.join(' ')]);
  expect(vectors).toHaveLength(3 * 768);
  expect(runtime.tokenize).toHaveBeenCalledWith(`${kind}: ${content.join(' ')}`);
  const actual = runtime.run.mock.calls.flatMap(([{ input_ids, attention_mask }]) => {
    const [rows, width] = input_ids.dims;
    expect(width).toBeLessThanOrEqual(512);
    return Array.from({ length: rows }, (_, row) => {
      const start = row * width;
      return Array.from(input_ids.data.slice(start, start + width), Number)
        .filter((_, index) => attention_mask.data[start + index] === 1n).slice(2, -1);
    }).flat();
  });
  expect(actual).toEqual(content);
  await encoder.dispose();
});

test('reports missing files for the requested size', async () => {
  const unstaged = path.join(root, 'unstaged');
  const encoder = localMeaningEncoder(unstaged);
  await expect(encoder.encode('small', 'query', ['credit'])).rejects.toMatchObject({
    message: 'The small meaning search model files are missing.',
    code: 'missingModel',
    cause: { code: 'ENOENT', path: expect.stringContaining(unstaged + path.sep) },
  });
});

test('reports the first required file even when a later access fails sooner', async () => {
  const config = path.join(root, 'medium', 'config.json');
  const tokenizer = path.join(root, 'medium', 'tokenizer.json');
  const configError = Object.assign(new Error(`ENOENT: no such file or directory, access '${config}'`), {
    code: 'ENOENT',
  });
  const { access } = await vi.importActual<typeof fs>('node:fs/promises');
  const spy = vi.spyOn(fs, 'access').mockImplementation(async (file, mode) => {
    if (file === config) {
      await setImmediate();
      throw configError;
    }
    if (file === tokenizer) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, access '${tokenizer}'`), { code: 'ENOENT' });
    }
    await access(file, mode);
  });
  try {
    const failure = await localMeaningEncoder(root).encode('medium', 'query', ['credit'])
      .catch((error: unknown) => error);
    expect(errorText(failure)).toContain(configError.message);
    expect(failure).toMatchObject({ code: 'missingModel', cause: configError });
  } finally {
    spy.mockRestore();
  }
});

const wordsOf = (count: number) => Array.from({ length: count }, (_, index) => String(index + 200)).join(' ');

test('returns each text its own vector in input order whatever the batch order', async () => {
  const encoder = localMeaningEncoder(root);
  const texts = [5, 1, 9, 2, 7, 3, 300, 4].map(wordsOf);
  const together = await encoder.encode('medium', 'passage', texts);
  for (const [index, text] of texts.entries()) {
    const alone = await encoder.encode('medium', 'passage', [text]);
    expect(Array.from(together.subarray(index * 768, (index + 1) * 768))).toEqual(Array.from(alone));
  }
  await encoder.dispose();
});

test('packs batches under the token budget and encodes every text once', async () => {
  const encoder = localMeaningEncoder(root);
  runtime.run.mockClear();
  const texts = [...Array.from({ length: 200 }, () => wordsOf(1)), ...Array.from({ length: 3 }, () => wordsOf(400))];
  const vectors = await encoder.encode('medium', 'passage', texts);
  expect(vectors).toHaveLength(203 * 768);
  const shapes = runtime.run.mock.calls.map(([{ input_ids }]) => input_ids.dims as number[]);
  expect(shapes.reduce((total, [rows]) => total + rows, 0)).toBe(203);
  for (const [rows, width] of shapes) expect(rows === 1 || rows * width <= MEANING_BATCH_TOKENS).toBe(true);
  expect(shapes.length).toBeLessThan(203);
  await encoder.dispose();
});

test('sorts a 1.1 million row batch by length and packs it under the token budget', async () => {
  const count = 1_100_000;
  const checked = new Error('Model inputs checked');
  runtime.tokenize.mockReturnValue([101, 102]);
  runtime.tokenize.mockReturnValueOnce([101, 123, 102]);
  runtime.load.mockImplementationOnce(async () => Object.assign((inputs: HiddenInput) => {
    expect(inputs.input_ids.dims).toEqual([Math.floor(MEANING_BATCH_TOKENS / 3), 3]);
    throw checked;
  }, { dispose: () => {} }));
  const encoder = localMeaningEncoder(root);
  try {
    await expect(encoder.encode('small', 'passage', Array<string>(count).fill('Agreement'))).rejects.toBe(checked);
  } finally {
    await encoder.dispose();
    runtime.tokenize.mockReset();
  }
}, 30_000);

test('reports the first required missing model file even when later checks would finish sooner', async () => {
  const missingRoot = path.join(root, 'missing');
  const first = path.join(missingRoot, 'small', 'config.json');
  await expect(localMeaningEncoder(missingRoot).check!('small')).rejects.toMatchObject({
    code: 'missingModel', cause: { code: 'ENOENT', path: first },
  });
});
