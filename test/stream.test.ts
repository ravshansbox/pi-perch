import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import {
  normalizeContext,
  type AssistantMessageEvent,
  type Model,
  type Tool,
} from '@earendil-works/pi-ai';

import { SYSTEM_PREFIX, SYSTEM_PREFIX_NOTICE } from '../src/config.ts';
import { resetPerchTurnCache, streamPerch } from '../src/stream.ts';

const model = {
  id: 'perch-standard',
  name: 'Perch Standard',
  api: 'perch-api',
  provider: 'perch',
  baseUrl: 'https://app.perchai.app',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 16_384,
} as Model<any>;

const readTool: Tool = {
  name: 'read',
  description: 'Read a file',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
  },
};

function makeTicket(overrides: Record<string, unknown> = {}) {
  const claims = { tid: 'tid-1', uid: 'user-1', wid: 'ws-1', run: 'tkt-1' };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return {
    ok: true,
    ticket: `header.${payload}.signature`,
    ticketId: 'tid-1',
    runId: 'tkt-1',
    surface: 'cli',
    profile: 'standard',
    enforced: false,
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

function perchFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
  ticket = makeTicket(),
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/api/perch-terminal/turn-ticket')) return Response.json(ticket);
    if (url.endsWith('/api/perch-terminal/public-model-default')) {
      return Response.json({ ok: true, selection: { chatModelId: 'wandb-kimi-k2-6' } });
    }
    return handler(url, init);
  }) as unknown as typeof fetch;
}

function sse(events: unknown[]): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

async function collect(
  stream: AsyncIterable<AssistantMessageEvent>,
): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function contextWithUsers() {
  return normalizeContext({
    systemPrompt: 'You are pi.',
    messages: [{ role: 'user', content: 'Hi', timestamp: 1 }],
  });
}

beforeEach(() => {
  resetPerchTurnCache();
});

test('assistant streams reasoning, text and usage from Perch', async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  let ticketUrl = '';
  let ticketInit: RequestInit | undefined;
  let seenPayload: unknown;
  let seenStatus = 0;

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/perch-terminal/turn-ticket')) {
      ticketUrl = url;
      ticketInit = init;
      return Response.json(makeTicket());
    }
    if (url.endsWith('/api/perch-terminal/public-model-default')) {
      return Response.json({ ok: true, selection: { chatModelId: 'wandb-kimi-k2-6' } });
    }
    capturedUrl = url;
    capturedInit = init;
    return sse([
      { type: 'reasoning_delta', text: 'Think' },
      { type: 'answer_delta', text: 'Hello' },
      { type: 'answer_delta', text: ' world' },
      {
        type: 'done',
        ok: true,
        text: 'Hello world',
        content: [{ type: 'text', text: 'Hello world' }],
        toolCalls: [],
        finishReason: 'stop',
        provider: 'perch',
        model: 'deepseek-ai/DeepSeek-V4.1-Flash',
        usage: {
          inputTokens: 100,
          outputTokens: 5,
          cacheReadInputTokens: 20,
          totalTokens: 125,
        },
      },
    ]);
  }) as unknown as typeof fetch;

  try {
    const context = normalizeContext({
      systemPrompt: 'You are pi.',
      messages: [{ role: 'user', content: 'Say hello', timestamp: 1 }],
      tools: [readTool],
    });
    const events = await collect(
      streamPerch(model, context, {
        apiKey: 'access-token',
        maxTokens: 1024,
        temperature: 0.2,
        reasoning: 'low',
        onPayload: (payload) => {
          seenPayload = payload;
          return payload;
        },
        onResponse: (response) => {
          seenStatus = response.status;
        },
      }),
    );

    assert.equal(ticketUrl, 'https://app.perchai.app/api/perch-terminal/turn-ticket');
    assert.equal(ticketInit?.method, 'POST');
    const ticketHeaders = new Headers(ticketInit?.headers);
    assert.equal(ticketHeaders.get('authorization'), 'Bearer access-token');
    assert.equal(ticketHeaders.get('user-agent'), 'perchai-cli/2.4.150');
    assert.equal(ticketHeaders.get('x-perch-locale'), 'en');
    assert.deepEqual(JSON.parse(String(ticketInit?.body)), {
      surface: 'cli',
      profile: 'standard',
      ticketClient: 2,
    });

    assert.equal(capturedUrl, 'https://app.perchai.app/api/perch-terminal/model-call');
    assert.equal(capturedInit?.method, 'POST');
    const headers = new Headers(capturedInit?.headers);
    assert.equal(headers.get('authorization'), 'Bearer access-token');
    assert.equal(headers.get('accept'), 'text/event-stream');
    assert.equal(headers.get('user-agent'), 'perchai-cli/2.4.150');
    assert.equal(headers.get('x-perch-locale'), 'en');
    assert.equal(headers.get('x-perch-call-delta'), '1');
    assert.ok(headers.get('x-perch-turn-ticket')?.startsWith('header.'));

    const body = JSON.parse(String(capturedInit?.body)) as Record<string, any>;
    assert.equal(body['lane'], 'chat');
    assert.equal(body['preferredModelId'], 'wandb-kimi-k2-6');
    assert.equal(body['roostModelChoice'], undefined);
    assert.equal(body['clientSurface'], 'cli');
    assert.equal(body['strictManual'], false);
    assert.equal(body['resendAfterOutput'], true);
    assert.equal(body['runId'], 'tkt-1');
    assert.deepEqual(body['attribution'], {
      userId: 'user-1',
      workspaceId: 'ws-1',
      runId: 'tkt-1',
      lane: 'chat',
      source: 'cli',
      billingMultiplier: null,
    });
    assert.equal(body['request']['maxTokens'], 1024);
    assert.equal(body['request']['temperature'], 0.2);
    assert.equal(body['request']['toolChoice'], 'auto');

    const messages = body['request']['messages'];
    assert.equal(messages[0].role, 'system');
    assert.ok(String(messages[0].content).startsWith(SYSTEM_PREFIX));
    assert.ok(String(messages[0].content).includes(SYSTEM_PREFIX_NOTICE));
    assert.match(String(messages[0].content), /You are pi\./);
    assert.equal(messages[1].role, 'user');
    assert.equal(messages[1].content.length, 2);
    assert.match(String(messages[1].content[0].text), /^<perch_turn_context>/);
    assert.deepEqual(messages[1].content[1], { type: 'text', text: 'Say hello' });
    assert.deepEqual(body['request']['tools'][0], {
      type: 'function',
      function: { name: 'read', description: 'Read a file', parameters: readTool.parameters },
    });

    assert.ok(seenPayload);
    assert.equal(seenStatus, 200);
    assert.deepEqual(
      events.map((event) => event.type),
      [
        'start',
        'thinking_start',
        'thinking_delta',
        'thinking_end',
        'text_start',
        'text_delta',
        'text_delta',
        'text_end',
        'done',
      ],
    );
    const done = events.at(-1);
    assert.equal(done?.type, 'done');
    if (done?.type !== 'done') throw new Error('Expected done event');
    assert.equal(done.reason, 'stop');
    assert.equal(done.message.responseModel, 'deepseek-ai/DeepSeek-V4.1-Flash');
    assert.deepEqual(done.message.usage, {
      input: 100,
      output: 5,
      cacheRead: 20,
      cacheWrite: 0,
      totalTokens: 125,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    assert.deepEqual(done.message.content, [
      { type: 'thinking', thinking: 'Think' },
      { type: 'text', text: 'Hello world' },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('assistant reuses a turn ticket across consecutive calls', async () => {
  const originalFetch = globalThis.fetch;
  let ticketCalls = 0;
  let defaultModelCalls = 0;
  let modelCalls = 0;

  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.endsWith('/api/perch-terminal/turn-ticket')) {
      ticketCalls += 1;
      return Response.json(makeTicket());
    }
    if (url.endsWith('/api/perch-terminal/public-model-default')) {
      defaultModelCalls += 1;
      return Response.json({ ok: true, selection: { chatModelId: 'wandb-kimi-k2-6' } });
    }
    modelCalls += 1;
    return sse([
      { type: 'answer_delta', text: 'ok' },
      { type: 'done', ok: true, text: 'ok', toolCalls: [], finishReason: 'stop' },
    ]);
  }) as unknown as typeof fetch;

  try {
    await collect(streamPerch(model, contextWithUsers(), { apiKey: 'access-token' }));
    await collect(streamPerch(model, contextWithUsers(), { apiKey: 'access-token' }));
    assert.equal(ticketCalls, 1);
    assert.equal(defaultModelCalls, 1);
    assert.equal(modelCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('assistant streams tool calls and history from Perch', async () => {
  const originalFetch = globalThis.fetch;
  let requestBody: Record<string, any> = {};

  globalThis.fetch = perchFetch(async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, any>;
    return sse([
      {
        type: 'tool_call_delta',
        toolCalls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'read', arguments: '{"path":"a.txt"}' },
          },
        ],
      },
      {
        type: 'done',
        ok: true,
        text: '',
        content: [],
        toolCalls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'read', arguments: '{"path":"a.txt"}' },
          },
        ],
        finishReason: 'tool_calls',
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      },
    ]);
  });

  try {
    const context = normalizeContext({
      systemPrompt: 'You are pi.',
      messages: [
        { role: 'user', content: 'Read a file', timestamp: 1 },
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'a.txt' } }],
          api: 'perch-api',
          provider: 'perch',
          model: 'perch-standard',
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'toolUse',
          timestamp: 2,
        },
        {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'read',
          content: [{ type: 'text', text: 'file contents' }],
          isError: false,
          timestamp: 3,
        },
      ],
      tools: [readTool],
    });

    const events = await collect(streamPerch(model, context, { apiKey: 'access-token' }));

    const messages = requestBody['request']['messages'];
    assert.deepEqual(messages[2], {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read', arguments: '{"path":"a.txt"}' },
        },
      ],
    });
    assert.deepEqual(messages[3], {
      role: 'tool',
      tool_call_id: 'call_1',
      content: 'file contents',
    });

    assert.deepEqual(
      events.map((event) => event.type),
      ['start', 'toolcall_start', 'toolcall_delta', 'toolcall_end', 'done'],
    );
    const done = events.at(-1);
    assert.equal(done?.type, 'done');
    if (done?.type !== 'done') throw new Error('Expected done event');
    assert.equal(done.reason, 'toolUse');
    assert.deepEqual(done.message.content, [
      {
        type: 'toolCall',
        id: 'call_1',
        name: 'read',
        arguments: { path: 'a.txt' },
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('assistant uses payload replaced by onPayload hook', async () => {
  const originalFetch = globalThis.fetch;
  let requestBody: Record<string, any> = {};
  const observedEvents: unknown[] = [];

  globalThis.fetch = perchFetch(async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, any>;
    return sse([
      { type: 'answer_delta', text: 'ok' },
      { type: 'done', ok: true, text: 'ok', toolCalls: [], finishReason: 'stop' },
    ]);
  });

  try {
    await collect(
      streamPerch(model, contextWithUsers(), {
        apiKey: 'access-token',
        onPayload: (payload) => ({ ...(payload as object), lane: 'chat' }),
        onProviderStreamEvent: (event) => {
          observedEvents.push(event);
        },
      }),
    );

    assert.equal(requestBody['lane'], 'chat');
    assert.equal(observedEvents.length, 2);
    assert.deepEqual(observedEvents[0], { type: 'answer_delta', text: 'ok' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('assistant reports Perch HTTP failures as error events', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = perchFetch(
    async () =>
      new Response(
        JSON.stringify({
          error: 'Your plan does not include this model.',
          errorCode: 'starter_model_blocked',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      ),
  );

  try {
    const events = await collect(
      streamPerch(model, contextWithUsers(), { apiKey: 'access-token' }),
    );
    const last = events.at(-1);
    assert.equal(last?.type, 'error');
    if (last?.type !== 'error') throw new Error('Expected error event');
    assert.equal(last.reason, 'error');
    assert.match(last.error.errorMessage ?? '', /plan does not include this model/i);
    assert.equal(last.error.stopReason, 'error');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('assistant reports a failed Perch done frame', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = perchFetch(async () =>
    sse([{ type: 'done', ok: false, error: 'Upstream model unavailable', errorCode: 'api_error' }]),
  );

  try {
    const events = await collect(
      streamPerch(model, contextWithUsers(), { apiKey: 'access-token' }),
    );
    const last = events.at(-1);
    assert.equal(last?.type, 'error');
    if (last?.type !== 'error') throw new Error('Expected error event');
    assert.match(last.error.errorMessage ?? '', /Upstream model unavailable/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('assistant reports an aborted Perch request', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new DOMException('Aborted', 'AbortError');
  }) as unknown as typeof fetch;

  try {
    const controller = new AbortController();
    controller.abort();
    const events = await collect(
      streamPerch(model, contextWithUsers(), {
        apiKey: 'access-token',
        signal: controller.signal,
      }),
    );
    const last = events.at(-1);
    assert.equal(last?.type, 'error');
    if (last?.type !== 'error') throw new Error('Expected error event');
    assert.equal(last.reason, 'aborted');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('assistant reports provider stream hook failures', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = perchFetch(async () =>
    sse([
      { type: 'answer_delta', text: 'ok' },
      { type: 'done', ok: true, text: 'ok', toolCalls: [], finishReason: 'stop' },
    ]),
  );

  try {
    const events = await collect(
      streamPerch(model, contextWithUsers(), {
        apiKey: 'access-token',
        onProviderStreamEvent: () => {
          throw new Error('hook failed');
        },
      }),
    );
    const last = events.at(-1);
    assert.equal(last?.type, 'error');
    if (last?.type !== 'error') throw new Error('Expected error event');
    assert.match(last.error.errorMessage ?? '', /hook failed/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
