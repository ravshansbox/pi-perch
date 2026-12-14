import { randomUUID } from 'node:crypto';
import {
  collapseSystemMessages,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type JsonObject,
  type Model,
  type SimpleStreamOptions,
  type StopReason,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai';

import {
  appUrl,
  PERCH_LOCALE,
  PERCH_USER_AGENT,
  SYSTEM_PREFIX,
  SYSTEM_PREFIX_NOTICE,
} from './config.ts';

interface WireToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: WireToolCall[];
  tool_call_id?: string;
}

interface NormalizedToolCall {
  id: string;
  name: string;
  argumentsText: string;
}

interface PerchUsage {
  inputTokens?: unknown;
  outputTokens?: unknown;
  cacheReadInputTokens?: unknown;
  cacheWriteInputTokens?: unknown;
  totalTokens?: unknown;
  promptTokens?: unknown;
  completionTokens?: unknown;
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  total_tokens?: unknown;
  cachedInputTokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_write_input_tokens?: unknown;
}

interface PerchDoneEvent {
  type: 'done';
  ok?: boolean;
  text?: string;
  toolCalls?: unknown;
  finishReason?: string;
  model?: string;
  usage?: PerchUsage;
  error?: string;
  errorCode?: string;
}

type PerchEvent = Record<string, unknown> & { type?: string };

function userContent(content: string | readonly { type: string; text?: string }[]): string {
  if (typeof content === 'string') return content;
  return content
    .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

function toWireMessages(context: TranscriptContext): WireMessage[] {
  const systemPrompt = getCurrentSystemPrompt(context.messages).trim();
  const content = [SYSTEM_PREFIX, SYSTEM_PREFIX_NOTICE, systemPrompt].filter(Boolean).join('\n\n');
  const messages: WireMessage[] = [{ role: 'system', content }];

  for (const message of collapseSystemMessages(context).messages) {
    if (message.role === 'system') continue;
    if (message.role === 'user') {
      messages.push({ role: 'user', content: userContent(message.content) });
      continue;
    }
    if (message.role === 'assistant') {
      const text = message.content
        .filter((block): block is TextContent => block.type === 'text')
        .map((block) => block.text)
        .join('');
      const toolCalls = message.content
        .filter((block): block is ToolCall => block.type === 'toolCall')
        .map((call) => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        }));
      messages.push({
        role: 'assistant',
        content: text,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }
    if (message.role === 'toolResult') {
      messages.push({
        role: 'tool',
        tool_call_id: message.toolCallId,
        content: message.content
          .map((block) => (block.type === 'text' ? block.text : ''))
          .filter(Boolean)
          .join('\n'),
      });
    }
  }

  return messages;
}

function toWireTools(context: TranscriptContext) {
  return getCurrentTools(context.messages).map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

export function buildPerchPayload(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): Record<string, unknown> {
  const request: Record<string, unknown> = { messages: toWireMessages(context) };
  const tools = toWireTools(context);
  if (tools.length) {
    request['tools'] = tools;
    request['toolChoice'] = options?.toolChoice ?? 'auto';
  }
  const maxTokens = options?.maxTokens ?? model.maxTokens;
  if (typeof maxTokens === 'number' && Number.isFinite(maxTokens)) {
    request['maxTokens'] = maxTokens;
  }
  if (typeof options?.temperature === 'number') {
    request['temperature'] = options.temperature;
  }

  return {
    request,
    runId: randomUUID(),
    lane: 'code',
    strictManual: false,
    roostModelChoice: 'standard',
    avoidModelIds: [],
    attribution: null,
    clientSurface: 'cli',
  };
}

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function createAssistantMessage(model: Model<Api>, timestamp: number): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: 'pending',
    timestamp,
  };
}

function toNumber(value: unknown): number {
  const number =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(number) ? number : 0;
}

function mapUsage(raw: PerchUsage | undefined): Usage {
  if (!raw || typeof raw !== 'object') return emptyUsage();
  const input = toNumber(raw.inputTokens ?? raw.promptTokens ?? raw.prompt_tokens);
  const output = toNumber(raw.outputTokens ?? raw.completionTokens ?? raw.completion_tokens);
  const cacheRead = toNumber(
    raw.cacheReadInputTokens ?? raw.cachedInputTokens ?? raw.cache_read_input_tokens,
  );
  const cacheWrite = toNumber(raw.cacheWriteInputTokens ?? raw.cache_write_input_tokens);
  const totalTokens =
    toNumber(raw.totalTokens ?? raw.total_tokens) || input + output + cacheRead + cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function normalizeToolCalls(raw: unknown): NormalizedToolCall[] {
  if (!Array.isArray(raw)) return [];
  const calls: NormalizedToolCall[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index] as
      | {
          id?: unknown;
          name?: unknown;
          arguments?: unknown;
          function?: { name?: unknown; arguments?: unknown };
        }
      | undefined;
    const name =
      typeof item?.function?.name === 'string'
        ? item.function.name
        : typeof item?.name === 'string'
          ? item.name
          : '';
    if (!name) continue;
    const rawArguments = item?.function?.arguments ?? item?.arguments;
    const argumentsText =
      typeof rawArguments === 'string' ? rawArguments : JSON.stringify(rawArguments ?? {});
    calls.push({
      id: typeof item?.id === 'string' && item.id ? item.id : `call_${index}`,
      name,
      argumentsText,
    });
  }
  return calls;
}

function parseArguments(text: string): { arguments: JsonObject; error?: string } {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { arguments: parsed as JsonObject };
    }
    return { arguments: {}, error: 'Tool arguments must be a JSON object.' };
  } catch (error) {
    return {
      arguments: {},
      error: error instanceof Error ? error.message : 'Tool arguments were not valid JSON.',
    };
  }
}

async function readErrorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  try {
    const parsed = JSON.parse(text) as { error?: unknown; errorCode?: unknown };
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error;
    if (typeof parsed.errorCode === 'string' && parsed.errorCode.trim()) return parsed.errorCode;
  } catch {
    // Fall through to plain text.
  }
  return text.trim() || `Perch model call failed with HTTP ${response.status}`;
}

export function streamPerch(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();

  void (async () => {
    const timestamp = Date.now();
    let assistant: AssistantMessage | null = null;

    try {
      const apiKey = options?.apiKey;
      if (!apiKey) throw new Error('No Perch access token. Run /login perch.');

      let payload: Record<string, unknown> = buildPerchPayload(model, context, options);
      const replaced = await options?.onPayload?.(payload, model);
      if (replaced !== undefined) payload = replaced as Record<string, unknown>;

      const fetchImpl = options?.fetch ?? globalThis.fetch;
      const response = await fetchImpl(`${appUrl()}/api/perch-terminal/model-call`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          Authorization: `Bearer ${apiKey}`,
          'User-Agent': PERCH_USER_AGENT,
          'x-perch-locale': PERCH_LOCALE,
        },
        body: JSON.stringify(payload),
        signal: options?.signal ?? null,
      });
      await options?.onResponse?.(
        { status: response.status, headers: Object.fromEntries(response.headers.entries()) },
        model,
      );
      if (!response.ok) throw new Error(await readErrorMessage(response));
      if (!response.body) throw new Error('Perch returned an empty response body.');

      assistant = createAssistantMessage(model, timestamp);
      const message = assistant;
      stream.push({ type: 'start', partial: message });

      let thinkingBlock: ThinkingContent | null = null;
      let thinkingIndex = -1;
      let textBlock: TextContent | null = null;
      let textIndex = -1;
      let pendingToolCalls: NormalizedToolCall[] = [];
      let doneEvent: PerchDoneEvent | null = null;

      const closeThinking = () => {
        if (!thinkingBlock) return;
        stream.push({
          type: 'thinking_end',
          contentIndex: thinkingIndex,
          content: thinkingBlock.thinking,
          partial: message,
        });
        thinkingBlock = null;
        thinkingIndex = -1;
      };

      const closeText = () => {
        if (!textBlock) return;
        stream.push({
          type: 'text_end',
          contentIndex: textIndex,
          content: textBlock.text,
          partial: message,
        });
        textBlock = null;
        textIndex = -1;
      };

      const appendThinking = (delta: string) => {
        if (!delta) return;
        if (!thinkingBlock) {
          closeText();
          thinkingIndex = message.content.length;
          thinkingBlock = { type: 'thinking', thinking: '' };
          message.content.push(thinkingBlock);
          stream.push({ type: 'thinking_start', contentIndex: thinkingIndex, partial: message });
        }
        thinkingBlock.thinking += delta;
        stream.push({
          type: 'thinking_delta',
          contentIndex: thinkingIndex,
          delta,
          partial: message,
        });
      };

      const appendText = (delta: string) => {
        if (!delta) return;
        if (!textBlock) {
          closeThinking();
          textIndex = message.content.length;
          textBlock = { type: 'text', text: '' };
          message.content.push(textBlock);
          stream.push({ type: 'text_start', contentIndex: textIndex, partial: message });
        }
        textBlock.text += delta;
        stream.push({ type: 'text_delta', contentIndex: textIndex, delta, partial: message });
      };

      const handleEvent = async (event: PerchEvent) => {
        await options?.onProviderStreamEvent?.(event, model);
        switch (event.type) {
          case 'answer_delta':
            if (typeof event['text'] === 'string') appendText(event['text']);
            break;
          case 'reasoning_delta':
            if (typeof event['text'] === 'string') appendThinking(event['text']);
            break;
          case 'tool_call_delta':
          case 'tool_use_end': {
            const calls = normalizeToolCalls(event['toolCalls']);
            if (calls.length) pendingToolCalls = calls;
            break;
          }
          case 'stream_restart':
            pendingToolCalls = [];
            break;
          case 'done':
            doneEvent = event as PerchDoneEvent;
            break;
          default:
            break;
        }
      };

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const processLine = async (rawLine: string) => {
        const line = rawLine.replace(/\r$/, '');
        if (!line.startsWith('data:')) return;
        const text = line.slice(5).trim();
        if (!text) return;
        let event: PerchEvent;
        try {
          event = JSON.parse(text) as PerchEvent;
        } catch {
          return;
        }
        await handleEvent(event);
      };

      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newline = buffer.indexOf('\n');
          while (newline >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            await processLine(line);
            newline = buffer.indexOf('\n');
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) await processLine(buffer);
      } finally {
        reader.releaseLock();
      }

      if (!doneEvent) throw new Error('Perch stream ended without a done event.');
      const done = doneEvent as PerchDoneEvent;
      if (done.ok === false) {
        throw new Error(done.error || done.errorCode || 'Perch reported a failed model call.');
      }

      closeThinking();
      if (!textBlock && typeof done.text === 'string' && done.text.length) {
        appendText(done.text);
      }
      closeText();

      const toolCalls = pendingToolCalls.length
        ? pendingToolCalls
        : normalizeToolCalls(done.toolCalls);
      for (const call of toolCalls) {
        const parsed = parseArguments(call.argumentsText);
        const toolCall: ToolCall = {
          type: 'toolCall',
          id: call.id,
          name: call.name,
          arguments: parsed.arguments,
          ...(parsed.error ? { argumentsError: parsed.error } : {}),
        };
        const contentIndex = message.content.length;
        message.content.push(toolCall);
        stream.push({ type: 'toolcall_start', contentIndex, partial: message });
        if (call.argumentsText) {
          stream.push({
            type: 'toolcall_delta',
            contentIndex,
            delta: call.argumentsText,
            partial: message,
          });
        }
        stream.push({ type: 'toolcall_end', contentIndex, toolCall, partial: message });
      }

      const finishReason = typeof done.finishReason === 'string' ? done.finishReason : '';
      const stopReason: StopReason =
        toolCalls.length > 0 || finishReason === 'tool_calls' || finishReason === 'tool_use'
          ? 'toolUse'
          : finishReason === 'length' || finishReason === 'max_tokens'
            ? 'length'
            : 'stop';
      message.stopReason = stopReason;
      message.usage = mapUsage(done.usage);
      if (typeof done.model === 'string' && done.model) message.responseModel = done.model;

      stream.push({
        type: 'done',
        reason: stopReason as 'stop' | 'length' | 'toolUse',
        message,
      });
      stream.end();
    } catch (error) {
      const aborted =
        Boolean(options?.signal?.aborted) ||
        (error instanceof Error &&
          (error.name === 'AbortError' || error.message.toLowerCase().includes('abort')));
      const errorMessage = error instanceof Error ? error.message : String(error);
      const message = assistant ?? createAssistantMessage(model, timestamp);
      message.stopReason = aborted ? 'aborted' : 'error';
      message.errorMessage = errorMessage;
      stream.push({ type: 'error', reason: aborted ? 'aborted' : 'error', error: message });
      stream.end();
    }
  })();

  return stream;
}
