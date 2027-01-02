/**
 * Prompt-based tool-calling fallback for models whose GGUF template has no native tool support.
 *
 * The tools are described in the system prompt as a compact JSON catalogue and the model is asked
 * to reply with `<tool_call>{"name": ..., "arguments": {...}}</tool_call>` blocks. Those blocks
 * are parsed out before any text reaches the UI, matching the shape of native tool calls.
 */
export type PromptToolDefinition = {
  type?: string;
  function: {
    name: string;
    description?: string;
    parameters?: {
      type?: string;
      properties?: Record<string, unknown>;
      required?: readonly string[];
    };
  };
};

export type ParsedToolCall = {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
};

export function formatToolsForPrompt(tools: PromptToolDefinition[]): string {
  const catalogue = tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description ?? '',
    parameters: tool.function.parameters ?? { type: 'object', properties: {} },
  }));
  return [
    'You can call the following tools when needed:',
    JSON.stringify(catalogue),
    'To call a tool, output a block exactly like this:',
    '<tool_call>{"name": "tool_name", "arguments": {"key": "value"}}</tool_call>',
    'Only call tools from the list. After a tool result is returned, continue answering the user.',
    'If no tool is needed, answer normally without a tool_call block.',
  ].join('\n');
}

/** Adds the prompt-tool instructions to the system message (creating one if needed). */
export function injectToolsIntoMessages<T extends { role: string; content: unknown }>(
  messages: T[],
  tools: PromptToolDefinition[],
): T[] {
  if (!tools.length) return messages;
  const instruction = formatToolsForPrompt(tools);
  const result = [...messages];
  const systemIndex = result.findIndex((message) => message.role === 'system');
  if (systemIndex >= 0) {
    const system = result[systemIndex];
    const content = typeof system.content === 'string'
      ? `${system.content}\n\n${instruction}`
      : system.content;
    result[systemIndex] = { ...system, content };
  } else {
    result.unshift({ role: 'system', content: instruction } as unknown as T);
  }
  return result;
}

function normalizeCall(value: unknown): { name: string; arguments: string } | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const fn = (record.function && typeof record.function === 'object' ? record.function : record) as Record<string, unknown>;
  const name = typeof fn.name === 'string' ? fn.name.trim() : '';
  if (!name) return null;
  const rawArgs = fn.arguments ?? fn.parameters ?? fn.args ?? {};
  let args: string;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    args = trimmed || '{}';
  } else {
    try {
      args = JSON.stringify(rawArgs ?? {});
    } catch {
      args = '{}';
    }
  }
  return { name, arguments: args };
}

function parseJsonPayload(payload: string): unknown {
  const trimmed = payload.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Try the outermost JSON object inside prose/whitespace.
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Extracts `<tool_call>...</tool_call>` blocks (or fenced ```tool_call blocks) from `text`.
 * Returns the remaining visible content and normalized tool calls.
 */
export function parsePromptToolCalls(text: string): { content: string; toolCalls: ParsedToolCall[] } {
  if (!text) return { content: '', toolCalls: [] };
  const toolCalls: ParsedToolCall[] = [];
  let content = text;

  const consume = (payload: string, fullMatch: string) => {
    const parsed = parseJsonPayload(payload);
    const candidates: unknown[] = [];
    if (Array.isArray(parsed)) candidates.push(...parsed);
    else if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      if (Array.isArray(record.tool_calls)) candidates.push(...record.tool_calls);
      else candidates.push(record);
    }
    const before = toolCalls.length;
    for (const candidate of candidates) {
      const normalized = normalizeCall(candidate);
      if (!normalized) continue;
      toolCalls.push({
        id: `call_prompt_${toolCalls.length + 1}`,
        type: 'function',
        function: normalized,
      });
    }
    if (toolCalls.length > before) {
      content = content.replace(fullMatch, '');
    }
  };

  const tagPattern = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  const matches: { payload: string; full: string }[] = [];
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(text)) !== null) {
    matches.push({ payload: match[1], full: match[0] });
  }
  for (const entry of matches) consume(entry.payload, entry.full);

  // A stop sequence may end generation right before the closing tag is emitted. Accept an
  // unterminated final <tool_call> block so prompt-based tool calling still works.
  const openMatch = /<tool_call>\s*([\s\S]*?)(?:<\/tool_call>|$)/i.exec(content);
  if (openMatch) {
    const payload = openMatch[1].replace(/<\/tool_call>\s*$/i, '');
    consume(payload, openMatch[0]);
  }

  if (!toolCalls.length) {
    const fencePattern = /```(?:tool_call|json)?\s*\n?([\s\S]*?)```/gi;
    const fenceMatches: { payload: string; full: string }[] = [];
    while ((match = fencePattern.exec(text)) !== null) {
      if (/"name"\s*:|"tool_calls"\s*:/.test(match[1])) {
        fenceMatches.push({ payload: match[1], full: match[0] });
      }
    }
    for (const entry of fenceMatches) consume(entry.payload, entry.full);
  }

  if (!toolCalls.length) {
    // Some templates stream a bare JSON tool-call object with no wrapper.
    const trimmed = text.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}') && /"(?:tool_calls|name)"\s*:/.test(trimmed)) {
      const parsed = parseJsonPayload(trimmed);
      const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
      const candidates = Array.isArray(record?.tool_calls) ? record!.tool_calls as unknown[] : record ? [record] : [];
      for (const candidate of candidates) {
        const normalized = normalizeCall(candidate);
        if (!normalized) continue;
        toolCalls.push({
          id: `call_prompt_${toolCalls.length + 1}`,
          type: 'function',
          function: normalized,
        });
      }
      if (toolCalls.length) content = '';
    }
  }

  return { content: content.replace(/\n{3,}/g, '\n\n').trim(), toolCalls };
}

/**
 * Removes tool-call markup from text as it streams. Complete blocks are dropped, and an
 * unterminated `<tool_call>` block is hidden until its closing tag arrives.
 */
export function stripPromptToolMarkup(text: string): string {
  if (!text) return '';
  let result = text.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '');
  const openTag = result.search(/<tool_call>/i);
  if (openTag >= 0) result = result.slice(0, openTag);
  const fence = result.indexOf('```tool_call');
  if (fence >= 0) result = result.slice(0, fence);
  return result;
}
