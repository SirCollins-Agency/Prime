jest.mock('@dr.pogodin/react-native-fs', () => ({ exists: jest.fn(), stat: jest.fn() }));
jest.mock('llama.rn', () => ({ loadLlamaModelInfo: jest.fn() }));
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => undefined),
}));

import { hashText, metadataFromGgufInfo, parseNumberList, quantFromFilename, templateSupportsTools } from '@/utils/models/ggufMetadata';

describe('ggufMetadata helpers', () => {
  it('parses scalar, array and bracket-string number lists', () => {
    expect(parseNumberList(2)).toEqual([2]);
    expect(parseNumberList('3')).toEqual([3]);
    expect(parseNumberList([1, '2', 'x'])).toEqual([1, 2]);
    expect(parseNumberList('[128001, 128009]')).toEqual([128001, 128009]);
    expect(parseNumberList(undefined)).toEqual([]);
  });

  it('extracts architecture-specific metadata and stops', () => {
    const metadata = metadataFromGgufInfo({
      'general.architecture': 'qwen3',
      'general.name': 'Qwen Test',
      'qwen3.context_length': '32768',
      'qwen3.embedding_length': 1024,
      'qwen3.block_count': 28,
      'qwen3.eos_token_id': '[151645, 151643]',
      'tokenizer.ggml.eos_token': '<|im_end|>',
      'tokenizer.ggml.add_bos_token': false,
      'tokenizer.chat_template': '{% if tools %}<tool_call>{% endif %}',
    }, { path: '/models/qwen3-1.7b-Q4_K_M.gguf', size: 1234, mtime: 999 });

    expect(metadata.architecture).toBe('qwen3');
    expect(metadata.contextLength).toBe(32768);
    expect(metadata.embeddingLength).toBe(1024);
    expect(metadata.blockCount).toBe(28);
    expect(metadata.eosTokenIds).toEqual([151645, 151643]);
    expect(metadata.eosTokenStrings).toContain('<|im_end|>');
    expect(metadata.addBos).toBe(false);
    expect(metadata.hasChatTemplate).toBe(true);
    expect(metadata.supportsToolsHint).toBe(true);
    expect(metadata.quantization).toBe('Q4_K_M');
    expect(metadata.chatTemplateHash).toBe(hashText(metadata.chatTemplate));
  });

  it('falls back cleanly for missing metadata', () => {
    const metadata = metadataFromGgufInfo({}, { path: '/tmp/unknown.gguf' });
    expect(metadata.architecture).toBe('');
    expect(metadata.contextLength).toBeNull();
    expect(metadata.hasChatTemplate).toBe(false);
    expect(metadata.supportsToolsHint).toBeNull();
  });

  it('detects tool support in templates and quant labels', () => {
    expect(templateSupportsTools('{{ tools }}<tool_call>')).toBe(true);
    expect(templateSupportsTools('{{ messages }}')).toBe(false);
    expect(templateSupportsTools(null)).toBe(false);
    expect(quantFromFilename('/x/model-IQ3_XXS.gguf')).toBe('IQ3_XXS');
    expect(quantFromFilename('/x/model.F16.gguf')).toBe('F16');
    expect(quantFromFilename('/x/model.gguf')).toBeNull();
  });
});
