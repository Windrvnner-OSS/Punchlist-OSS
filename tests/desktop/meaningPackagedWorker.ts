import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openMeaningFile } from '../../src/backend/meaningFile';
import type { MeaningModel } from '../../src/domain/meaningSearch';
import { desktopMeaning } from '../../src/desktop/meaningWorkerClient';

const [resources, localPath, mode] = process.argv.slice(2);
const appPath = join(resources, 'app.asar');
const workerFolder = join(resources, 'app.asar.unpacked', 'dist-desktop');
const passages = ['Credit agreement.', 'The credit agreement sets out the conditions for early repayment.'];
const query = 'What does the credit agreement say about early repayment?';
const docIds = ['credit', 'lease'];
const coverage = { docIds, completeListing: true };
const deal = 'smoke';
const specs = {
  small: { dimensions: 384, passage: '', query: 'Represent this sentence for searching relevant passages: ' },
  medium: { dimensions: 768, passage: 'passage: ', query: 'query: ' },
};
const vectorPath = (size: MeaningModel) => join(localPath, `meaning1-${size}-${deal}.bin`);
const open = (size: MeaningModel) => desktopMeaning(localPath, appPath, resources, {
  meaningSearch: true, meaningModel: size,
})!;

async function* batch(...texts: string[]) {
  yield texts;
}

function near(actual: number, expected: number) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) < 0.0001, `${actual} differs from ${expected}`);
}

async function oracle(size: MeaningModel) {
  const modules = readdirSync(workerFolder).filter((name) => /^meaning-runtime-.*\.mjs$/.test(name));
  assert.equal(modules.length, 1);
  const url = pathToFileURL(join(workerFolder, modules[0])).href;
  const runtime: typeof import('@huggingface/transformers') = await import(url);
  runtime.env.allowRemoteModels = false;
  runtime.env.useFSCache = false;
  runtime.env.fetch = async () => { throw new Error('Packaged smoke attempted a network request.'); };
  const folder = join(resources, 'meaning-models', size);
  const tokenizer = await runtime.AutoTokenizer.from_pretrained(folder, { local_files_only: true });
  const model = await runtime.AutoModel.from_pretrained(folder, { device: 'cpu', dtype: 'q8', local_files_only: true });
  try {
    const spec = specs[size];
    const inputs = [passages.map((text) => spec.passage + text), [spec.query + query]];
    const vectors = [];
    for (const texts of inputs) {
      const input = tokenizer(texts, { padding: true });
      const { last_hidden_state: hidden } = await model(input);
      const [count, width, dimensions] = hidden.dims;
      assert.deepEqual([count, dimensions], [texts.length, spec.dimensions]);
      if (texts.length > 1) assert.ok(Array.from(input.attention_mask.data).some((value) => Number(value) === 0));
      const data = hidden.data as Float32Array;
      for (let row = 0; row < count; row++) vectors.push(pool(input, data, row, width, dimensions, size));
    }
    return vectors;
  } finally {
    await model.dispose();
  }
}

function pool(
  input: { attention_mask: { data: ArrayLike<unknown> } }, hidden: Float32Array,
  row: number, width: number, dimensions: number, size: MeaningModel,
): number[] {
  const vector = Array.from({ length: dimensions }, (_, column) => {
    let total = 0;
    for (let token = 0; token < (size === 'small' ? 1 : width); token++) {
      const position = row * width + token;
      total += Number(input.attention_mask.data[position]) * hidden[position * dimensions + column];
    }
    return total;
  });
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return vector.map((value) => value / norm);
}

async function compareVectors(size: MeaningModel, score: number) {
  const expected = await oracle(size);
  const { dimensions } = specs[size];
  const file = await openMeaningFile(vectorPath(size), dimensions);
  try {
    const { vectors, spans } = await file.load();
    const span = spans.get('credit');
    assert.ok(span);
    assert.equal(span.count, passages.length);
    for (let row = 0; row < passages.length; row++) {
      const start = span.start + row * dimensions;
      const vector = vectors.subarray(start, start + dimensions);
      near(Math.hypot(...vector), 1);
      vector.forEach((value, column) => { near(value, expected[row][column]); });
    }
    const queryVector = expected[passages.length];
    const cosine = (vector: number[]) => vector.reduce((sum, value, column) => sum + value * queryVector[column], 0);
    near(score, Math.max(...expected.slice(0, passages.length).map(cosine)));
  } finally {
    await file.close();
  }
}

async function verifyModel(size: MeaningModel, previous?: MeaningModel) {
  const search = open(size);
  try {
    if (previous) {
      await search.put(deal, 'credit', batch(...passages));
      await search.cover(deal, coverage);
      const rebuilding = await search.rank(deal, query, docIds);
      assert.ok(rebuilding.result.ok);
      assert.equal(rebuilding.status?.serving, previous);
    } else {
      await search.put(deal, 'credit', batch(...passages));
    }
    await search.put(deal, 'lease', batch('The office lease sets the annual rent.'));
    await search.cover(deal, coverage);
    const { result, status } = await search.rank(deal, query, docIds);
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(status, { serving: size, indexed: 2, total: 2, unembedded: 0 });
    const credit = result.value.get('credit')!;
    const lease = result.value.get('lease')!;
    assert.ok(Number.isFinite(credit) && Number.isFinite(lease) && credit > lease);
    if (previous) assert.equal(existsSync(vectorPath(previous)), false);
    if (mode === 'both') await compareVectors(size, credit);
    const { node, napi } = process.versions;
    console.log(`Offline packaged ${size} model passed (Node ${node}, N-API ${napi}).`);
  } finally {
    await search.close();
  }
}

assert.equal(process.arch, 'x64');
await verifyModel('small');
if (mode === 'both') await verifyModel('medium', 'small');
