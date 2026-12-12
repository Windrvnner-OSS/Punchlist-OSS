import { access } from 'node:fs/promises';
import path from 'node:path';
import { chained, isKind } from '../domain/errors';
import { maxOf } from '../domain/extrema';
import type { MeaningModel } from '../domain/meaningSearch';
import { MEANING_BATCH_TOKENS, MEANING_PRECISION, MEANING_TOKEN_LIMIT, meaningModelSpec } from './meaningModels';
import type { MeaningEncoder } from './meaningSearch';

type Runtime = typeof import('@huggingface/transformers');
type Tokenizer = Awaited<ReturnType<Runtime['AutoTokenizer']['from_pretrained']>>;
type Model = Awaited<ReturnType<Runtime['AutoModel']['from_pretrained']>>;

const requiredFiles = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx'];

async function localModelFolder(root: string, size: MeaningModel) {
  const folder = path.resolve(root, size);
  try {
    for (const file of requiredFiles) {
      await access(path.join(folder, file));
    }
  } catch (error) {
    if (!isKind(error, 'ENOENT')) throw error;
    const missing = chained(`The ${size} meaning search model files are missing.`, error);
    throw Object.assign(missing, { code: 'missingModel' });
  }
  return folder;
}

async function loadLocalModel(root: string, size: MeaningModel) {
  const folder = await localModelFolder(root, size);
  process.stderr.write(`Loading the ${size} meaning search model.\n`);
  const runtime = await import('@huggingface/transformers');
  runtime.env.allowRemoteModels = false;
  runtime.env.useFSCache = false;
  runtime.env.fetch = async () => { throw new Error('Meaning search uses local model files only.'); };
  const tokenizer = await runtime.AutoTokenizer.from_pretrained(folder, { local_files_only: true });
  const model = await runtime.AutoModel.from_pretrained(folder, {
    device: 'cpu', dtype: MEANING_PRECISION, local_files_only: true,
  });
  return { size, tokenizer, model, Tensor: runtime.Tensor };
}

// Both staged tokenizers use one leading CLS and one trailing SEP token (#1823).
function* tokenSlices(tokenizer: Tokenizer, prefix: string, texts: readonly string[]) {
  for (const text of texts) {
    const ids = tokenizer.encode(prefix + text);
    if (ids.length <= MEANING_TOKEN_LIMIT) {
      yield ids;
      continue;
    }
    const prefixLength = prefix ? tokenizer.encode(prefix, { add_special_tokens: false }).length : 0;
    const head = ids.slice(0, 1 + prefixLength);
    const end = ids.length - 1;
    const capacity = MEANING_TOKEN_LIMIT - head.length - 1;
    for (let start = head.length; start < end; start += capacity) {
      yield [...head, ...ids.slice(start, Math.min(start + capacity, end)), ids[end]];
    }
  }
}

/**
 * Group row indexes for inference, longest rows first, so a batch pads little. A batch holds rows until
 * its row count times its longest row passes the token budget. Rows never pass the 512 token limit, so a batch
 * always holds at least two rows.
 */
function* lengthBatches(rows: readonly number[][]): Generator<number[]> {
  const order = rows.map((_, index) => index).sort((a, b) => rows[b].length - rows[a].length || a - b);
  for (let start = 0; start < order.length;) {
    const longest = rows[order[start]].length;
    const count = Math.floor(MEANING_BATCH_TOKENS / longest);
    yield order.slice(start, start + count);
    start += count;
  }
}

function modelInputs(Tensor: Runtime['Tensor'], rows: readonly number[][], pad: number) {
  const width = maxOf(rows, (row) => row.length);
  const shape = [rows.length, width];
  const ids = new BigInt64Array(rows.length * width).fill(BigInt(pad));
  const mask = new BigInt64Array(ids.length);
  for (const [index, row] of rows.entries()) {
    const offset = index * width;
    ids.set(row.map(BigInt), offset);
    mask.fill(1n, offset, offset + row.length);
  }
  return {
    input_ids: new Tensor('int64', ids, shape),
    attention_mask: new Tensor('int64', mask, shape),
    token_type_ids: new Tensor('int64', new BigInt64Array(ids.length), shape),
  };
}

function pooled(
  hidden: InstanceType<Runtime['Tensor']>, rows: readonly number[][], dimensions: number, pooling: 'cls' | 'mean',
): Float32Array {
  const [count, width, size] = hidden.dims;
  if (hidden.dims.length !== 3 || count !== rows.length || size !== dimensions
    || rows.some((row) => row.length > width) || !(hidden.data instanceof Float32Array)
    || hidden.data.length !== count * width * dimensions) {
    throw new Error('Meaning search returned invalid vectors.');
  }
  const vectors = new Float32Array(count * dimensions);
  for (const [index, row] of rows.entries()) {
    const vector = vectors.subarray(index * dimensions, (index + 1) * dimensions);
    // Sum only unpadded tokens. Unit scaling cancels division by their count.
    const tokens = pooling === 'cls' ? 1 : row.length;
    for (let token = 0; token < tokens; token++) {
      const offset = (index * width + token) * dimensions;
      for (let column = 0; column < dimensions; column++) vector[column] += hidden.data[offset + column];
    }
    const norm = Math.hypot(...vector);
    if (!norm || !Number.isFinite(norm)) throw new Error('Meaning search returned invalid vectors.');
    for (let column = 0; column < dimensions; column++) vector[column] /= norm;
  }
  return vectors;
}

async function infer(model: Model, inputs: ReturnType<typeof modelInputs>) {
  const output = await model(inputs);
  if (!output.last_hidden_state) throw new Error('Meaning search returned invalid vectors.');
  return output.last_hidden_state as InstanceType<Runtime['Tensor']>;
}

export function localMeaningEncoder(modelPath: string): MeaningEncoder {
  let session: Awaited<ReturnType<typeof loadLocalModel>> | undefined;
  async function dispose(): Promise<void> {
    if (!session) return;
    await session.model.dispose();
    session = undefined;
  }
  return {
    dispose,
    async check(size) {
      await localModelFolder(modelPath, size);
    },
    async encode(size, kind, texts) {
      if (!texts.length) throw new Error('Meaning search returned invalid vectors.');
      if (session?.size !== size) {
        await dispose();
        session = await loadLocalModel(modelPath, size);
      }
      const { tokenizer, model, Tensor } = session;
      const { dimensions, pooling, queryPrefix, passagePrefix } = meaningModelSpec(size);
      const rows = [...tokenSlices(tokenizer, kind === 'query' ? queryPrefix : passagePrefix, texts)];
      const vectors = new Float32Array(rows.length * dimensions);
      // Each batch is sorted by length. Its vectors go back to their input rows.
      for (const indexes of lengthBatches(rows)) {
        const batch = indexes.map((index) => rows[index]);
        const hidden = await infer(model, modelInputs(Tensor, batch, tokenizer.pad_token_id));
        const batchVectors = pooled(hidden, batch, dimensions, pooling);
        for (const [position, index] of indexes.entries()) {
          vectors.set(batchVectors.subarray(position * dimensions, (position + 1) * dimensions), index * dimensions);
        }
      }
      return vectors;
    },
  };
}
