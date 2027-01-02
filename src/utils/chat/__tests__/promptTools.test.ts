import { formatToolsForPrompt, injectToolsIntoMessages, parsePromptToolCalls, stripPromptToolMarkup } from '@/utils/chat/promptTools';

const tools = [{
  type: 'function',
  function: { name: 'get_weather', description: 'Get weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
}];

describe('promptTools', () => {
  it('formats and injects tool instructions into the system message', () => {
    expect(formatToolsForPrompt(tools)).toContain('get_weather');
    const injected = injectToolsIntoMessages([{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }], tools);
    expect(injected).toHaveLength(2);
    expect(String(injected[0].content)).toContain('sys');
    expect(String(injected[0].content)).toContain('get_weather');

    const withoutSystem = injectToolsIntoMessages([{ role: 'user', content: 'hi' }], tools);
    expect(withoutSystem[0].role).toBe('system');
    expect(withoutSystem).toHaveLength(2);
  });

  it('parses tool call blocks and removes them from visible content', () => {
    const parsed = parsePromptToolCalls('Let me check.\n<tool_call>{"name":"get_weather","arguments":{"city":"Paris"}}</tool_call>');
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0].function.name).toBe('get_weather');
    expect(parsed.toolCalls[0].function.arguments).toBe('{"city":"Paris"}');
    expect(parsed.content).toBe('Let me check.');
  });

  it('parses multiple calls and JSON argument strings', () => {
    const parsed = parsePromptToolCalls('<tool_call>{"name":"a","arguments":"{\\"x\\":1}"}</tool_call><tool_call>{"name":"b","arguments":{}}</tool_call>');
    expect(parsed.toolCalls.map((call) => call.function.name)).toEqual(['a', 'b']);
    expect(parsed.toolCalls[0].function.arguments).toBe('{"x":1}');
    expect(parsed.toolCalls[1].function.arguments).toBe('{}');
    expect(parsed.content).toBe('');
  });

  it('parses an unterminated tool call block cut off by a stop sequence', () => {
    const parsed = parsePromptToolCalls('Checking.\n<tool_call>{"name":"get_weather","arguments":{"city":"Paris"}}');
    expect(parsed.toolCalls).toHaveLength(1);
    expect(parsed.toolCalls[0].function.name).toBe('get_weather');
    expect(parsed.content).toBe('Checking.');
  });

  it('leaves ordinary text alone', () => {
    const parsed = parsePromptToolCalls('Just an answer.');
    expect(parsed.toolCalls).toEqual([]);
    expect(parsed.content).toBe('Just an answer.');
  });

  it('hides streaming tool markup including incomplete blocks', () => {
    expect(stripPromptToolMarkup('Hello <tool_call>{"name":')).toBe('Hello ');
    expect(stripPromptToolMarkup('Hello<tool_call>{"name":"x"}</tool_call> world')).toBe('Hello world');
    expect(stripPromptToolMarkup('plain text')).toBe('plain text');
  });
});
