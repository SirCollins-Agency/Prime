import {
  ContextWindowError,
  fitChatMessagesToBudget,
  isContextLimitError,
  promptBudgetFor,
  replyTokensFor,
  sanitizeToolMessageSequence,
} from '../contextBudget';

describe('context budget safety', () => {
  it('recognises native and hosted context-limit errors without matching unrelated failures', () => {
    expect(isContextLimitError(new Error('Context is full'))).toBe(true);
    expect(isContextLimitError('maximum context length exceeded')).toBe(true);
    expect(isContextLimitError({ status: 400, error: { message: 'input length and max_tokens exceed context limit' } })).toBe(true);
    expect(isContextLimitError({ status: 413 })).toBe(true);
    expect(isContextLimitError(new ContextWindowError())).toBe(true);
    expect(isContextLimitError(new Error('Invalid API key'))).toBe(false);
    expect(isContextLimitError(new Error('rate limit exceeded'))).toBe(false);
  });

  it('never returns a negative reply allowance', () => {
    expect(promptBudgetFor({ contextWindow: 512, replyReserve: 128, safetyMargin: 16 })).toBe(368);
    expect(replyTokensFor({ contextWindow: 512, promptTokens: 600, requested: 256, safetyMargin: 16 })).toBe(0);
    expect(replyTokensFor({ contextWindow: 512, promptTokens: 300, requested: 2048, safetyMargin: 16 })).toBe(196);
  });

  it('drops old history and shrinks remaining content to fit a hard budget', () => {
    const messages = [
      { role: 'system', content: 's'.repeat(200) },
      { role: 'user', content: 'old '.repeat(100) },
      { role: 'assistant', content: 'old answer '.repeat(100) },
      { role: 'user', content: 'latest question '.repeat(100) },
    ];
    const count = (items: typeof messages) =>
      items.reduce((sum, item) => sum + Math.ceil(item.content.length / 4), 0);

    const fitted = fitChatMessagesToBudget({
      messages,
      maxTokens: 80,
      countTokens: count,
      truncate: (text, maxChars) => (maxChars <= 0 ? '' : `${text.slice(0, Math.max(0, maxChars - 3))}...`),
    });

    expect(fitted.tokens).toBeLessThanOrEqual(80);
    expect(fitted.messages[0].role).toBe('system');
    expect(fitted.messages[fitted.messages.length - 1].role).toBe('user');
    expect(fitted.truncated).toBe(true);
  });

  it('strips image content before spending the remaining budget on text', () => {
    const messages = [
      { role: 'system', content: 'Be helpful.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is this?' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } },
        ],
      },
    ];
    const count = (items: typeof messages) =>
      items.reduce((sum, item) => {
        if (typeof item.content === 'string') return sum + Math.ceil(item.content.length / 4);
        return sum + item.content.reduce((partSum, part) => {
          if (part.type === 'image_url') return partSum + 400;
          return partSum + Math.ceil(String((part as any).text).length / 4);
        }, 0);
      }, 0);

    const fitted = fitChatMessagesToBudget({ messages, maxTokens: 20, countTokens: count, truncate: (t, n) => t.slice(0, n) });

    expect(fitted.tokens).toBeLessThanOrEqual(20);
    expect(typeof fitted.messages[fitted.messages.length - 1].content).toBe('string');
  });

  it('drops orphan tool results and incomplete tool-call groups without breaking valid pairs', () => {
    const cleaned = sanitizeToolMessageSequence([
      { role: 'system', content: 'sys' },
      { role: 'tool', tool_call_id: 'orphan', content: 'stale result' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'call_1' }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'result 1' },
      { role: 'user', content: 'next question' },
      {
        role: 'assistant',
        content: 'thinking out loud',
        tool_calls: [{ id: 'call_2' }],
      },
    ] as any[]);

    expect(cleaned.map(message => message.role)).toEqual(['system', 'assistant', 'tool', 'user', 'assistant']);
    expect((cleaned[4] as any).tool_calls).toBeUndefined();
    expect((cleaned[4] as any).content).toBe('thinking out loud');
  });

  it('trims history in tool-call groups so no tool message outlives its assistant call', () => {
    const messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'old question' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'old_call' }] },
      { role: 'tool', tool_call_id: 'old_call', content: 'old result '.repeat(50) },
      { role: 'user', content: 'new question' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'new_call' }] },
      { role: 'tool', tool_call_id: 'new_call', content: 'new result' },
    ] as any[];
    const count = (items: any[]) =>
      items.reduce((sum, item) => sum + Math.ceil(String(item.content ?? '').length / 4) + 4, 0);

    const fitted = fitChatMessagesToBudget({
      messages,
      maxTokens: 60,
      countTokens: count,
      truncate: (text, maxChars) => text.slice(0, maxChars),
    });

    expect(fitted.tokens).toBeLessThanOrEqual(60);
    expect(fitted.messages[0].role).toBe('system');
    expect(fitted.messages.some(message => message.role === 'tool' && message.tool_call_id === 'old_call')).toBe(false);
    // Any remaining tool message still has its assistant tool_calls message before it.
    for (let i = 0; i < fitted.messages.length; i++) {
      if (fitted.messages[i].role !== 'tool') continue;
      expect(fitted.messages[i - 1].role === 'assistant' || fitted.messages[i - 1].role === 'tool').toBe(true);
    }
  });
});
