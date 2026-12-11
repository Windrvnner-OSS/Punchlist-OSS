import { rolldown } from 'rolldown';

export async function buildWorker(input: string, file: string): Promise<void> {
  const bundle = await rolldown({ input, external: [/^node:/, '@huggingface/transformers'] });
  try {
    await bundle.write({ file, format: 'esm' });
  } finally {
    await bundle.close();
  }
}
