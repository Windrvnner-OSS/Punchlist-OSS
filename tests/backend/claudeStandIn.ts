// The Anthropic API in memory, for the Claude connector's tests and the AI check. No network and no key.
import type Anthropic from '@anthropic-ai/sdk';
import type { SeenTurn } from './connectorAgentKit';

export interface Reply {
  /** extra usage fields the reply reports, such as cache token counts */
  usage?: Record<string, number | undefined> | null;
  status?: number;
  body?: unknown;
  stop?: string;
  text?: string;
  down?: boolean;
  tool?: { id: string; name: string; input: Record<string, unknown> };
  tools?: NonNullable<Reply['tool']>[];
}

interface Options {
  replies?: Reply[];
  answer?: (seen: SeenTurn) => Reply;
  noTools?: boolean;
  models?: { id: string; display_name?: string }[];
}

type Message = Anthropic.MessageParam;
type MessagesRequest = Anthropic.MessageCreateParamsNonStreaming & Record<string, unknown>;
type StoredFile = { name: string; type: string; text: string };

const CREATED_AT = '2026-11-14T00:00:00Z';
const json = (body: unknown, status = 200) => Response.json(body, { status });
export const claudeErrorBody = (type: string, message: string) => ({ type: 'error', error: { type, message } });

/** The Messages API requires the next user turn to provide a result for each preceding tool call. */
function missingResult(messages: Message[]): string | undefined {
  const index = messages.map((message) => message.role).lastIndexOf('assistant');
  const asked = messages[index]?.content;
  if (!Array.isArray(asked)) return undefined;
  const next = messages[index + 1];
  const answered = new Set(next?.role === 'user' && Array.isArray(next.content)
    ? next.content.flatMap((block) => block.type === 'tool_result' ? [block.tool_use_id] : [])
    : []);
  for (const block of asked) {
    if (block.type === 'tool_use' && !answered.has(block.id)) return block.id;
  }
  return undefined;
}

function textOf(block: Anthropic.ContentBlockParam): string {
  if (block.type === 'text') return block.text;
  if (block.type !== 'tool_result') return '';
  if (typeof block.content === 'string') return block.content;
  return (block.content ?? []).flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
}

function readTurn(input: MessagesRequest, files: Map<string, StoredFile>): SeenTurn {
  const user = input.messages.filter((message) => message.role === 'user');
  const parts = user.flatMap((message) => typeof message.content === 'string'
    ? [{ type: 'text' as const, text: message.content }]
    : message.content);
  const system = typeof input.system === 'string' ? input.system : input.system?.map((block) => block.text).join('\n');
  const documents = parts.flatMap((block) => {
    if (block.type !== 'document' || block.source.type !== 'file') return [];
    return [files.get(block.source.file_id)?.text ?? ''];
  });
  return {
    system: system ?? '',
    said: parts.map(textOf).filter(Boolean).join('\n'),
    files: documents.join(' '),
    tools: !!input.tools,
  };
}

function replyTo(input: MessagesRequest, files: Map<string, StoredFile>, options: Options): Reply {
  const missing = missingResult(input.messages);
  if (missing) {
    return { status: 400, body: claudeErrorBody('invalid_request_error', `Missing tool_result for ${missing}`) };
  }
  if (input.tools && options.noTools) {
    return { status: 400, body: claudeErrorBody('invalid_request_error', 'This model does not support tools.') };
  }
  return options.answer?.(readTurn(input, files)) ?? options.replies?.shift() ?? {};
}

function messageResponse(reply: Reply) {
  if (reply.status) return json(reply.body ?? claudeErrorBody('invalid_request_error', 'bad'), reply.status);
  const tools = reply.tools ?? (reply.tool ? [reply.tool] : []);
  const content = tools.length ? tools.map((tool) => ({ type: 'tool_use', ...tool }))
    : [{ type: 'text', text: reply.text ?? 'ok' }];
  return json({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'x', content,
    stop_reason: reply.stop ?? (tools.length ? 'tool_use' : 'end_turn'),
    usage: reply.usage === null ? undefined : { input_tokens: 10, output_tokens: 2, ...reply.usage },
  });
}

function fileDescription(id: string, file: StoredFile, size = 1) {
  return { id, type: 'file', filename: file.name, mime_type: file.type, size_bytes: size, created_at: CREATED_AT };
}

async function fileResponse(
  request: Request, path: string, files: Map<string, StoredFile>, nextId: () => string,
) {
  if (path === '/v1/files') {
    if (request.method === 'POST') {
      const upload = (await request.formData()).get('file') as File;
      const id = nextId();
      const file = { name: upload.name, type: upload.type, text: await upload.text() };
      files.set(id, file);
      return json(fileDescription(id, file, upload.size));
    }
    const data = [...files].map(([id, file]) => fileDescription(id, file));
    return json({ data, has_more: false, first_id: null, last_id: null });
  }
  const removed = /^\/v1\/files\/(.+)$/.exec(path);
  if (removed && request.method === 'DELETE') {
    if (!files.delete(removed[1])) return json(claudeErrorBody('not_found_error', 'gone'), 404);
    return json({ id: removed[1], type: 'file_deleted' });
  }
  return json(claudeErrorBody('not_found_error', path), 404);
}

/** A file store and the portion of the Messages and Models APIs used by the connector. */
export function fakeApi(script: Reply[] | Options = []) {
  const options = Array.isArray(script) ? { replies: script } : script;
  const files = new Map<string, StoredFile>();
  const sent: Record<string, unknown>[] = [];
  let nextFile = 0;

  const fetch: typeof globalThis.fetch = async (url, init) => {
    const request = new Request(url, init);
    const path = new URL(request.url).pathname;
    if (path === '/v1/messages') {
      const input = await request.json() as MessagesRequest;
      const reply = replyTo(input, files, options);
      if (reply.down) throw new TypeError('fetch failed');
      sent.push(input);
      return messageResponse(reply);
    }
    if (path === '/v1/models') {
      const models = options.models ?? [{ id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5' }];
      const data = models.map((model) => ({ type: 'model', created_at: CREATED_AT, ...model }));
      return json({ data, has_more: false, first_id: data[0]?.id, last_id: data.at(-1)?.id });
    }
    return fileResponse(request, path, files, () => `file_${++nextFile}`);
  };
  return { fetch, files, sent };
}
