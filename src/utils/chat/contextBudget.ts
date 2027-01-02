/**
 * Shared context-window safety helpers.
 *
 * A model request must never be sent when the prompt is known to exceed the window, and raw
 * provider/native "context full" strings must never reach the chat transcript. Providers use these
 * helpers together with a real tokenizer where available and conservative estimates otherwise.
 */

/** Minimum context window we let an on-device model run with. Below this even the system prompt cannot fit. */
export const MIN_ON_DEVICE_CONTEXT = 512;

/** Smallest reply we try to leave room for when fitting an on-device prompt. */
export const MIN_REPLY_TOKENS = 64;

/**

 * Native and hosted providers all word a context-window rejection differently. Keep the list
 * narrow enough not to misclassify rate limits/auth errors, but broad enough to catch OpenAI,
 * Anthropic, Gemini, llama.cpp, Ollama and LM Studio variants.
 */
const CONTEXT_LIMIT_PATTERNS: RegExp[] = [
  /\bcontext\s+(?:is\s+)?full\b/i,
  /\bcontext[_\s-]?(?:length|window|limit)\b.*\b(?:exceed|too|maximum|max|full|limit)\b/i,
  /\b(?:prompt|input|request|message|token)\b.*\b(?:too\s+long|too\s+large|exceeds?|maximum|max)\b/i,
  /\b(?:maximum|max)\b.*\b(?:context|token|prompt)\b/i,
  /\b(?:token|context)\s+limit\s+(?:reached|exceeded)\b/i,
  /\b(?:input|prompt)\s+length\b.*\b(?:limit|exceed)\b/i,
  /\bn_(?:ctx|keep|predict)\b/i,
  /\bexceeds?\s+the\s+(?:model'?s\s+)?context\b/i,
  /\bnot\s+enough\s+context\b/i,
];

/** Thrown when a prompt cannot be made to fit even after trimming optional content. */
export class ContextWindowError extends Error {
  readonly code = 'context_window';
  constructor(message = 'The message could not be fitted into the model context window.') {
    super(message);
    this.name = 'ContextWindowError';
  }
}

export function isContextLimitError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof ContextWindowError) return true;
  const value = error as { message?: unknown; error?: unknown; code?: unknown; status?: unknown };
  const status = Number(value.status ?? value.code);
  if (status === 413) return true;
  const parts = [
    typeof error === 'string' ? error : '',
    typeof value.message === 'string' ? value.message : '',
    typeof value.error === 'string' ? value.error : '',
    (() => {
      try { return JSON.stringify(error); } catch { return ''; }
    })(),
  ];
  const text = parts.join(' ');
  return CONTEXT_LIMIT_PATTERNS.some(pattern => pattern.test(text));
}

/** A user-facing replacement that never leaks a native "Context is full" string into the chat. */
export const CONTEXT_LIMIT_FRIENDLY_MESSAGE =
  'This message could not fit inside the selected model\'s context window. Try a larger context length, a shorter message, or fewer enabled tools.';

export function friendlyContextMessage(): string {
  return CONTEXT_LIMIT_FRIENDLY_MESSAGE;
}

/** Tokens a prompt may occupy once the reply reserve and safety margin are set aside. */
export function promptBudgetFor({
  contextWindow,
  replyReserve,
  safetyMargin = 0,
}: {
  contextWindow: number;
  replyReserve: number;
  safetyMargin?: number;
}): number {
  return Math.max(0, Math.floor(contextWindow) - Math.max(0, Math.floor(replyReserve)) - Math.max(0, Math.floor(safetyMargin)));
}

/** Reply tokens that fit after a prompt, never going negative. */
export function replyTokensFor({
  contextWindow,
  promptTokens,
  requested,
  safetyMargin = 0,
}: {
  contextWindow: number;
  promptTokens: number;
  requested: number;
  safetyMargin?: number;
}): number {
  const room = Math.max(0, Math.floor(contextWindow) - Math.floor(promptTokens) - Math.max(0, Math.floor(safetyMargin)));
  return Math.max(0, Math.min(Math.max(0, Math.floor(requested)), room));
}

/** Minimal shape needed to validate an OpenAI-style tool-call conversation. */
export type BudgetMessage = {
  role?: string;
  content?: any;
  tool_calls?: Array<{ id?: string }>;
  tool_call_id?: string;
};

function messageText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part: any) => part?.type === 'text')
      .map((part: any) => String(part?.text ?? ''))
      .join('\n');
  }
  if (content == null) return '';
  try { return JSON.stringify(content); } catch { return String(content); }
}

/**
 * Makes a message list acceptable to strict OpenAI-compatible APIs after history trimming:
 * orphan `tool` messages are dropped, and assistant tool-call messages are only kept together
 * with a complete set of matching tool results. Without this, trimming history can leave a
 * `tool` message whose `tool_calls` assistant was removed, which providers reject with a 400
 * unrelated to the context window.
 */
export function sanitizeToolMessageSequence<T extends BudgetMessage>(messages: T[]): T[] {
  const result: T[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const callIds = message.tool_calls.map(call => call?.id).filter((id): id is string => !!id);
      const toolBlock: T[] = [];
      let j = i + 1;
      while (j < messages.length && messages[j]?.role === 'tool') {
        toolBlock.push(messages[j]);
        j++;
      }
      const returned = new Set(toolBlock.map(tool => tool.tool_call_id).filter(Boolean));
      const complete = callIds.length > 0 && callIds.every(id => returned.has(id));
      if (complete) {
        result.push(message, ...toolBlock);
      } else if (messageText(message.content).trim()) {
        // Keep any visible assistant text as a plain message, dropping the incomplete call.
        const plain = { ...(message as any) };
        delete plain.tool_calls;
        result.push(plain as T);
      }
      i = j - 1;
      continue;
    }
    // A tool message with no preceding assistant tool call is invalid anywhere.
    if (message?.role === 'tool') continue;
    result.push(message);
  }
  return result;
}

type MessageGroup<T> = { message: T; toolBlock?: T[] };

function groupToolMessages<T extends BudgetMessage>(messages: T[]): { system: T | null; groups: MessageGroup<T>[] } {
  const system = messages[0]?.role === 'system' ? messages[0] : null;
  const start = system ? 1 : 0;
  const groups: MessageGroup<T>[] = [];
  for (let i = start; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const toolBlock: T[] = [];
      let j = i + 1;
      while (j < messages.length && messages[j]?.role === 'tool') {
        toolBlock.push(messages[j]);
        j++;
      }
      groups.push({ message, toolBlock });
      i = j - 1;
      continue;
    }
    groups.push({ message });
  }
  return { system, groups };
}

function flattenGroups<T>(system: T | null, groups: MessageGroup<T>[]): T[] {
  const out: T[] = system ? [system] : [];
  for (const group of groups) {
    out.push(group.message, ...(group.toolBlock ?? []));
  }
  return out;
}

/**
 * Drops history and shrinks oversized content until a generic message list fits the supplied token
 * budget. Used by external providers where we know the window but do not own the tokenizer.
 *
 * The newest exchange and the system message are kept; optional middle messages are removed
 * first. Tool-call groups are removed atomically so the resulting request never contains orphaned
 * tool results. Nothing in the returned messages should still be expected to trigger a context
 * rejection.
 */
export function fitChatMessagesToBudget<T extends BudgetMessage>({
  messages,
  maxTokens,
  countTokens,
  truncate,
}: {
  messages: T[];
  maxTokens: number;
  countTokens: (messages: T[]) => number;
  truncate: (text: string, maxChars: number) => string;
}): { messages: T[]; tokens: number; truncated: boolean } {
  if (!messages.length) return { messages: [], tokens: 0, truncated: false };
  let truncated = false;
  // Start from a structurally valid sequence. If sanitising removes something, that's a trim.
  let working = sanitizeToolMessageSequence(messages);
  if (working.length !== messages.length) truncated = true;
  let tokens = countTokens(working);
  if (tokens <= maxTokens) return { messages: working, tokens, truncated };

  // Remove oldest history groups, always keeping the system message and the newest group.
  let parsed = groupToolMessages(working);
  while (parsed.groups.length > 1 && tokens > maxTokens) {
    parsed.groups.shift();
    truncated = true;
    working = flattenGroups(parsed.system, parsed.groups);
    tokens = countTokens(working);
  }

  // Drop inline image attachments if present (they are large and optional for fitting).
  if (tokens > maxTokens) {
    const next = working.map(message => {
      if (!Array.isArray(message.content)) return message;
      const textParts = message.content.filter((part: any) => part?.type === 'text');
      if (textParts.length === message.content.length) return message;
      truncated = true;
      return { ...message, content: textParts.map((part: any) => String(part.text ?? '')).join('\n') };
    });
    working = next as T[];
    tokens = countTokens(working);
  }

  // Shrink the two messages that must remain: system first, then the latest user/anchor message.
  const shrink = (index: number) => {
    const message = working[index];
    if (!message) return;
    const text = messageText(message.content);
    if (!text.length) return;
    const isStructured = typeof message.content !== 'string';
    if (isStructured) {
      working[index] = { ...message, content: text } as T;
      truncated = true;
      tokens = countTokens(working);
    }
    let length = text.length;
    while (tokens > maxTokens && length > 0) {
      length = Math.floor(length * 0.75);
      working[index] = { ...message, content: length <= 0 ? '' : truncate(text, length) } as T;
      truncated = true;
      tokens = countTokens(working);
      if (length <= 1) {
        working[index] = { ...message, content: '' } as T;
        tokens = countTokens(working);
        break;
      }
    }
  };

  if (tokens > maxTokens) shrink(0);
  if (tokens > maxTokens) shrink(working.length - 1);
  // A tool block can retain earlier tool results after the latest one is shrunk - shrink those too.
  for (let i = working.length - 1; i >= 0 && tokens > maxTokens; i--) {
    if (i === 0 || i === working.length - 1) continue;
    shrink(i);
  }

  return { messages: working, tokens, truncated };
}
