import { clearToolSelectionCache, selectTools, tokenizeForSelection, type SelectableTool } from '@/utils/ToolsManager/toolSelector';

const make = (name: string, description: string): SelectableTool => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: { type: 'object', properties: { query: { description: `${name} query` } }, required: [] },
  },
});

const tools: SelectableTool[] = [
  make('web_search', 'Search the public web for current information'),
  make('get_weather', 'Read the forecast and temperature for a location'),
  make('create_calendar_event', 'Add an event to the calendar'),
  make('create_text_file', 'Write a text file or markdown document'),
];

describe('toolSelector', () => {
  beforeEach(() => clearToolSelectionCache());

  it('returns all tools when under the limit', async () => {
    const selected = await selectTools(tools, 'anything', { topN: 10 });
    expect(selected).toBe(tools);
  });

  it('selects relevant tools deterministically', async () => {
    const selected = await selectTools(tools, 'what is the weather forecast today?', { topN: 2 });
    expect(selected.map((tool) => tool.function.name)[0]).toBe('get_weather');
    const again = await selectTools(tools, 'what is the weather forecast today?', { topN: 2 });
    expect(again.map((tool) => tool.function.name)).toEqual(selected.map((tool) => tool.function.name));
  });

  it('preserves catalog order for ties and empty prompts', async () => {
    const selected = await selectTools(tools, '', { topN: 2 });
    expect(selected.map((tool) => tool.function.name)).toEqual(['web_search', 'get_weather']);
  });

  it('drops stop words and supports plural matching', () => {
    expect(tokenizeForSelection('Please create the events')).toEqual(['create', 'events', 'event']);
  });

  it('blends optional embedding scores and falls back when embeddings fail', async () => {
    const selected = await selectTools(tools, 'write markdown', {
      topN: 1,
      embeddingScores: [0, 0, 0, 1],
    });
    expect(selected[0].function.name).toBe('create_text_file');

    const fallback = await selectTools(tools, 'forecast temperature', {
      topN: 1,
      embed: async () => { throw new Error('embedder missing'); },
    });
    expect(fallback[0].function.name).toBe('get_weather');
  });
});
