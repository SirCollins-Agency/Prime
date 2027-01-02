import { clearGenerationProfileCache, defaultMaxOutputForTask, resolveGenerationProfile } from '@/utils/chat/generationProfile';
import { detectTemplateFamily, normalizeStopSequences, stripTrailingStopMarkers, validateTemplateOverride } from '@/utils/chat/templatePack';

describe('templatePack', () => {
  it('normalizes stops without duplicates, longest first', () => {
    expect(normalizeStopSequences(['</s>', '<|im_end|>', '</s>', '', '  '])).toEqual(['<|im_end|>', '</s>']);
  });

  it('detects model families from names and templates', () => {
    expect(detectTemplateFamily({ modelId: 'unsloth/Qwen3.5-2B-GGUF' })?.family).toBe('qwen');
    expect(detectTemplateFamily({ chatTemplate: '<start_of_turn>user' })?.family).toBe('gemma');
    expect(detectTemplateFamily({ modelId: 'unknown/model', chatTemplate: 'nothing here' })).toBeNull();
  });

  it('validates template overrides via structure sanity checks', () => {
    expect(validateTemplateOverride('').valid).toBe(false);
    expect(validateTemplateOverride('{% if x %}{% endif %}{{ add_generation_prompt }}').valid).toBe(true);
    expect(validateTemplateOverride('{% if x %}{{ add_generation_prompt }}').valid).toBe(false);
  });

  it('strips trailing stop markers without cutting mid-text mentions', () => {
    expect(stripTrailingStopMarkers('hello<|im_end|>\n', ['<|im_end|>'])).toBe('hello');
    expect(stripTrailingStopMarkers('the <|im_end|> token is special', ['<|im_end|>'])).toBe('the <|im_end|> token is special');
  });
});

describe('generationProfile', () => {
  beforeEach(() => clearGenerationProfileCache());

  it('prefers user override, then metadata, then provider, then fallback', () => {
    const metadata = {
      path: '/m.gguf', size: 1, mtime: 1, architecture: 'qwen3', name: null,
      contextLength: 8192, embeddingLength: null, blockCount: null, fileType: null,
      quantization: null, chatTemplate: '{{ tools }}<tool_call>', chatTemplateHash: 'h',
      hasChatTemplate: true, eosTokenIds: [2], bosTokenIds: [], eosTokenStrings: ['<|im_end|>'],
      bosTokenStrings: [], addBos: false, addEos: false, supportsToolsHint: true,
    };
    const fromMetadata = resolveGenerationProfile({ metadata });
    expect(fromMetadata.contextWindow).toBe(8192);
    expect(fromMetadata.source.contextLength).toBe('metadata');
    expect(fromMetadata.stopSequences).toContain('<|im_end|>');
    expect(fromMetadata.toolProtocol).toBe('native');

    const userOverride = resolveGenerationProfile({
      metadata,
      userOverride: { contextWindow: 4096, stopSequences: ['STOP'] },
      providerCapabilities: { contextWindow: 65536 },
    });
    expect(userOverride.contextWindow).toBe(4096);
    expect(userOverride.source.contextLength).toBe('user');
    expect(userOverride.stopSequences).toEqual(['STOP']);

    const fallback = resolveGenerationProfile({});
    expect(fallback.contextWindow).toBe(2048);
    expect(fallback.toolProtocol).toBe('prompt-fallback');
    expect(fallback.stopSequences.length).toBeGreaterThan(0);
  });

  it('uses prompt fallback when the runtime reports no native tool calling', () => {
    const profile = resolveGenerationProfile({
      modelId: 'Qwen3-1.7B',
      metadata: {
        path: '/q.gguf', size: 1, mtime: 1, architecture: 'qwen3', name: null,
        contextLength: 4096, embeddingLength: null, blockCount: null, fileType: null,
        quantization: null, chatTemplate: '{{ tools }}<tool_call>', chatTemplateHash: 'h',
        hasChatTemplate: true, eosTokenIds: [], bosTokenIds: [], eosTokenStrings: [],
        bosTokenStrings: [], addBos: false, addEos: false, supportsToolsHint: true,
      },
      nativeToolCalling: false,
    });
    expect(profile.toolProtocol).toBe('prompt-fallback');
    expect(profile.source.toolProtocol).toBe('runtime');
    expect(profile.stopSequences).toContain('</tool_call>');
  });

  it('clamps output budgets to the context window and scales by task', () => {
    expect(defaultMaxOutputForTask('utility', 2048)).toBeLessThan(defaultMaxOutputForTask('chat', 2048));
    expect(defaultMaxOutputForTask('long-form', 8192)).toBeGreaterThan(defaultMaxOutputForTask('chat', 8192));
    const profile = resolveGenerationProfile({
      providerCapabilities: { contextWindow: 1024, maxOutputTokens: 4096 },
    });
    expect(profile.contextWindow).toBe(1024);
    expect(profile.maxOutputTokens).toBeLessThanOrEqual(1024 - 64);
    expect(profile.effectiveMaxOutput).toBeLessThan(profile.contextWindow);
  });
});
