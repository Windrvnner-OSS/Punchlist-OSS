// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { pdf } from '../backend/docsKit';
import { openAiStandIn } from '../backend/openaiStandIn';
import { goodReply, retrySettings, runProviderFailures } from './providerFailures';
import { providerHarness } from './providerHarness';

const quote = 'The approved reserve is 731 units.';
const filename = 'Reserve.pdf';
const bytes = pdf(quote);
const cases = [
  { provider: 'openai', api: 'responses', endpoint: '/v1/responses' },
  { provider: 'openai', api: 'chat', endpoint: '/v1/chat/completions' },
  { provider: 'gateway', api: 'responses', endpoint: '/v1/responses' },
  { provider: 'azure', api: 'responses', endpoint: '/openai/v1/responses' },
] as const;

test.each(cases)('$provider $api answers with the document and the configured route', async (route) => {
  const server = await openAiStandIn({
    azure: route.provider === 'azure',
    inputTokens: 734,
    answer({ files }) {
      if (!files.includes(quote)) return { text: '{"text":"No evidence","sources":[]}' };
      const doc = [...server.files.values()][0]?.name.split('__')[0]
        ?? server.sent.at(-1)?.body.input?.at(-1)?.content?.find((part: { filename?: string }) => part.filename)
          ?.filename.split('__')[0];
      const text = [[{ sentence: quote, cites: [1] }]];
      return { text: JSON.stringify({ text, sources: [{ doc, page: 1, quote }] }) };
    },
  });
  try {
    const cli = await providerHarness(route.provider, server.address, route.api);
    try {
      await cli.setup('good-token');
      const file = path.join(cli.root, filename);
      await writeFile(file, bytes);
      const result = await cli.ok(['ask', '--message', 'What reserve was approved?', '--file', file]);
      expect(result).toMatchObject({ text: expect.stringContaining(quote), sources: [{ doc: filename }] });
      expect(await cli.saved(result.messageId)).toMatchObject({ thread: { tokens: 744 } });
      expect(server.seen).toContainEqual(expect.objectContaining({
        path: route.endpoint, method: 'POST',
        authorization: route.provider === 'azure' ? undefined : 'Bearer good-token',
        apiKey: route.provider === 'azure' ? 'good-token' : undefined,
      }));
      const turn = server.sent.find(({ body }) =>
        (body.input ?? body.messages)?.at(-1)?.content?.some((part: { text?: string }) =>
          part.text?.includes('What reserve was approved?')));
      const parts = (turn?.body.input ?? turn?.body.messages)?.at(-1)?.content;
      expect(turn?.body.model).toBe('model-standard');
      if (route.provider === 'azure') {
        expect(parts).toContainEqual({
          type: 'input_file', filename: expect.stringMatching(/__Reserve\.pdf$/),
          file_data: `data:application/pdf;base64,${Buffer.from(bytes).toString('base64')}`,
        });
        expect(server.files.size).toBe(0);
      } else {
        const [id] = server.files.keys();
        expect([...server.files.values()]).toMatchObject([
          { purpose: 'user_data', text: Buffer.from(bytes).toString() },
        ]);
        expect(parts).toContainEqual(route.api === 'chat'
          ? { type: 'file', file: { file_id: id } }
          : { type: 'input_file', file_id: id });
      }
    } finally {
      await cli.close();
    }
  } finally {
    await server.close();
  }
}, processTimeout);

test.each(cases)('$provider $api handles connector and reply failures through the CLI', async (route) => {
  const replies: ('empty' | 'cutoff')[] = [];
  const server = await openAiStandIn({
    azure: route.provider === 'azure', tokens: ['good-token', 'replacement-token'],
    answer: () => {
      const reply = replies.shift();
      if (reply === 'empty') return { text: '' };
      if (reply === 'cutoff') return { text: '{"text":', finish: 'length' };
      return { text: goodReply };
    },
  });
  try {
    const cli = await providerHarness(route.provider, server.address, route.api, retrySettings);
    try {
      const probe = route.provider === 'azure' ? '/openai/v1/models' : '/v1/models';
      await runProviderFailures(cli, {
        chat: ({ seconds, milliseconds, ...fault }) => server.faults.push({
          ...fault, path: route.endpoint, retryAfter: seconds?.toString(), retryAfterMs: milliseconds?.toString(),
        }),
        probe: (fault) => server.faults.push({ ...fault, path: probe }),
        nextReply: (reply) => replies.push(reply),
        chatAttempts: () => server.seen.filter(({ path }) => path === route.endpoint)
          .map(({ at, authorization, apiKey, body }) => ({ at, key: authorization ?? apiKey, body })),
        probeAttempts: () => server.seen.filter(({ path }) => path === probe),
      }, route.provider);
    } finally {
      await cli.close();
    }
  } finally {
    await server.close();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
