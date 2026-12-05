// @vitest-environment node
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from 'vitest';
import { pdf } from '../backend/docsKit';
import { northStandIn } from '../backend/northStandIn';
import { goodReply, retrySettings, runProviderFailures } from './providerFailures';
import { providerHarness } from './providerHarness';

const source = 'The evidence code is WINTER-916.';
const bytes = pdf(source);
const filename = 'Café evidence.pdf';

test('North answers with a citation from the processed native file, not inline document text', async () => {
  const north = await northStandIn({
    processAfter: 2,
    pageSize: 1,
    answer: (_body, files) => {
      const file = files[0];
      if (!file) return '{"text":"No file","sources":[]}';
      const quote = Buffer.from(file.bytes).toString().match(/Td \(([^)]+)\) Tj/)?.[1];
      const doc = file.filename.split('__')[0];
      return JSON.stringify({ text: `${quote} [1]`, sources: [{ doc, page: 1, quote }] });
    },
  });
  try {
    for (const [id, name] of [
      ['personal', 'Unrelated.pdf'],
      ['duplicate-first', 'doc_000000000000000000000000__Retained.pdf'],
      ['duplicate-next', 'doc_000000000000000000000000__Retained.pdf'],
    ]) {
      north.files.set(id, { id, filename: name, type: 'application/pdf', bytes, created_at: 1, looks: 2 });
    }
    const cli = await providerHarness('north', north.address);
    try {
      await cli.setup('good-token');
      const file = path.join(cli.root, filename);
      await writeFile(file, bytes);
      const answer = await cli.ok(['ask', '--message', 'What is the evidence code?', '--file', file]);
      expect(answer).toMatchObject({ text: expect.stringContaining(source), sources: [{ doc: filename }] });

      expect(await cli.saved(answer.messageId)).toMatchObject({ thread: { tokens: 14 } });
      expect(north.seen).toContainEqual(expect.objectContaining({
        method: 'GET', path: '/v1/files', query: expect.stringContaining('next_token='),
      }));
      expect(north.seen).toContainEqual(expect.objectContaining({
        method: 'DELETE', path: '/v1/files/duplicate-next',
      }));
      expect(north.files.has('duplicate-next')).toBe(false);
      expect(north.files.has('personal')).toBe(true);

      const uploaded = [...north.files.values()].find((item) => item.filename.endsWith('Cafe evidence.pdf'));
      expect(uploaded).toBeDefined();
      expect(uploaded!.bytes).toEqual(bytes);
      const turn = north.chats.find((chat) => chat.file_ids?.includes(uploaded!.id));
      expect(turn).toMatchObject({ stream: false, file_ids: [uploaded!.id] });
      expect(JSON.stringify(turn?.messages)).not.toContain(source);
      const chatAt = north.seen.findIndex(({ method, path }) => method === 'POST' && path === '/v1/chat');
      const beforeChat = north.seen.slice(0, chatAt);
      expect(beforeChat.filter(({ method, path }) => method === 'GET' && path === `/v1/files/${uploaded!.id}`))
        .toHaveLength(2);
      const conversation = (await cli.saved(answer.messageId))?.thread?.id;
      expect(conversation).toBeTruthy();
      await cli.ok(['ask', '--continue', '--message', 'Please confirm the same answer.']);
      expect(north.chats).toContainEqual(expect.objectContaining({ conversation: { id: conversation } }));
    } finally {
      await cli.close();
    }
  } finally {
    await north.close();
  }
}, 90_000);

test('North handles connector and reply failures through the CLI', async () => {
  const replies: ('empty' | 'cutoff')[] = [];
  const north = await northStandIn({
    tokens: ['good-token', 'replacement-token'],
    answer: () => {
      const reply = replies.shift();
      if (reply === 'empty') return '';
      if (reply === 'cutoff') return { text: '{"text":', finish: 'MAX_TOKENS' };
      return goodReply;
    },
  });
  try {
    const cli = await providerHarness('north', north.address, 'responses', retrySettings);
    try {
      const probe = '/v1/users/me';
      const endpoint = '/v1/chat';
      await runProviderFailures(cli, {
        chat: ({ seconds, ...fault }) => north.faults.push({
          ...fault, path: endpoint, retryAfter: seconds,
          ...(fault.status === 400
            ? { code: 'INVALID_REQUEST', message: 'The prompt is too long for the model context length.' }
            : {}),
        }),
        probe: (fault) => north.faults.push({ ...fault, path: probe }),
        nextReply: (reply) => replies.push(reply),
        chatAttempts: () => north.seen.filter(({ path }) => path === endpoint)
          .map(({ at, auth, body }) => ({ at, key: auth, body })),
        probeAttempts: () => north.seen.filter(({ path }) => path === probe),
      }, 'north');
    } finally {
      await cli.close();
    }
  } finally {
    await north.close();
  }
}, 90_000);

test.each([
  { outcome: 'processing error', failFile: /evidence/, processAfter: 2, message: 'could not read' },
  { outcome: 'processing timeout', processAfter: Number.POSITIVE_INFINITY, message: 'after 10 seconds' },
  { outcome: 'processing lookup refusal', processAfter: 2, lookupStatus: 403, message: '403' },
])('North cleans up an upload after a $outcome', async ({ failFile, processAfter, lookupStatus, message }) => {
  const north = await northStandIn({ failFile, processAfter, answer: () => goodReply });
  north.faults.push({ path: '/v2/models', status: 404 });
  if (lookupStatus) north.faults.push({ path: '/v1/files/file_1', status: lookupStatus });
  try {
    const cli = await providerHarness('north', north.address, 'responses', { processWait: 10_000 });
    try {
      await cli.setup('good-token');
      expect(north.seen).toContainEqual(expect.objectContaining({ method: 'GET', path: '/v1/models' }));
      const file = path.join(cli.root, filename);
      await writeFile(file, bytes);
      const refused = await cli.invoke(['ask', '--message', 'What evidence is there?', '--file', file]);
      expect(refused.code).toBe(1);
      expect(JSON.parse(refused.stdout).error.message).toContain(message);

      expect(north.seen).toContainEqual(expect.objectContaining({ method: 'POST', path: '/v1/files' }));
      expect(north.seen).toContainEqual(expect.objectContaining({ method: 'DELETE', path: '/v1/files/file_1' }));
      expect(north.files.has('file_1')).toBe(false);
      expect(north.seen.some(({ path }) => path === '/v1/chat')).toBe(false);
    } finally {
      await cli.close();
    }
  } finally {
    await north.close();
  }
}, 60_000);

test('North native tools continue the conversation and receive their correlated result', async () => {
  const north = await northStandIn({
    answer: (body) => {
      if (!body.tools) return goodReply;
      const result = body.messages?.find((message) => message.role === 'tool');
      const call = result
        ? { name: 'answer', arguments: goodReply }
        : { name: 'brief', arguments: '{}' };
      return { calls: [call] };
    },
  });
  try {
    const cli = await providerHarness('north', north.address, 'responses', { northNativeTools: true });
    try {
      await cli.setup('good-token');
      expect(await cli.ok(['ask', '--message', 'What is the deal overview?']))
        .toMatchObject({ state: 'done' });
      const first = north.chats.findIndex((body) => body.tools);
      expect(north.chats[first]).toMatchObject({
        tool_choice: 'REQUIRED',
        tools: expect.arrayContaining([{ type: 'north_tool', north_tool: { name: 'file_reader' } }]),
      });
      expect(north.chats[first + 1]).toMatchObject({
        conversation: { id: `conv_${first + 1}` },
        messages: expect.arrayContaining([
          expect.objectContaining({ role: 'tool', tool_call_id: `call_${first + 1}_0` }),
        ]),
      });
    } finally {
      await cli.close();
    }
  } finally {
    await north.close();
  }
}, 60_000);

test('North reports My Files storage refusal without deleting personal files or sending uncited chat', async () => {
  // Model the published aggregate limit. The error code is synthetic because the guide does not define one.
  // https://private.docs.cohere.com/docs/get-started/supported-files
  const quota = 100_000_000;
  const north = await northStandIn({ myFilesBytes: quota });
  const personal = {
    id: 'personal', filename: 'Personal.pdf', type: 'application/pdf',
    bytes: new Uint8Array(quota), created_at: 1, looks: 2,
  };
  north.files.set(personal.id, personal);
  try {
    const cli = await providerHarness('north', north.address);
    try {
      await cli.setup('good-token');
      const file = path.join(cli.root, filename);
      await writeFile(file, bytes);
      const refused = await cli.invoke(['ask', '--message', 'What evidence is there?', '--file', file]);
      expect(refused.code).toBe(1);
      expect(JSON.parse(refused.stdout).error.message).toContain('storage limit');
      expect([...north.files.keys()]).toEqual([personal.id]);
      expect(north.seen.some(({ method }) => method === 'DELETE')).toBe(false);
      expect(north.chats).toHaveLength(0);
    } finally {
      await cli.close();
    }
  } finally {
    await north.close();
  }
}, 60_000);
