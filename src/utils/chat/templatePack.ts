/**
 * Bundled, offline template/model-family pack.
 *
 * Every entry describes stop/EOS behaviour and whether the family's usual chat template supports
 * native tool calling. The pack never replaces a working GGUF template blindly - it only supplies
 * metadata for choosing stops, reasoning defaults and a tool protocol when the runtime asks.
 */
export type TemplateFamily =
  | 'qwen'
  | 'gemma'
  | 'llama'
  | 'lfm3'
  | 'granite'
  | 'phi'
  | 'smollm'
  | 'mistral'
  | 'unknown';

export type TemplatePackEntry = {
  id: string;
  family: TemplateFamily;
  /** Matches model ids / architecture names. */
  pattern: RegExp;
  /** Chat-template substrings that identify this family's template even if the model id does not. */
  templatePatterns?: RegExp[];
  /** End-of-turn token strings that terminate a reply for this family only. */
  eosTokens: string[];
  /** Extra stopping markers used when the family's template leaks an end marker into plain text. */
  stopMarkers: string[];
  /** Whether the family template is known to support native tools when llama.cpp's Jinja renderer accepts it. */
  nativeTools: boolean;
  /** Whether reasoning/thinking mode exists for the family. */
  reasoning: boolean;
  /** Markers that only end a prompt-based tool call block (never added to native tool calling). */
  promptToolStopMarkers: string[];
  addBos?: boolean;
  addEos?: boolean;
};

export const TEMPLATE_PACK_VERSION = '1';

export const TEMPLATE_PACK: TemplatePackEntry[] = [
  {
    id: 'qwen',
    family: 'qwen',
    pattern: /qwen|qwq/i,
    templatePatterns: [/<\|im_start\|>/, /<tool_call>/],
    eosTokens: ['<|im_end|>', '<|endoftext|>'],
    stopMarkers: ['<|im_end|>', '<|endoftext|>'],
    nativeTools: true,
    reasoning: true,
    promptToolStopMarkers: ['<|tool_call_end|>', '</tool_call>', '</tools>'],
    addBos: false,
    addEos: false,
  },
  {
    id: 'gemma',
    family: 'gemma',
    pattern: /gemma/i,
    templatePatterns: [/<start_of_turn>/, /<end_of_turn>/],
    eosTokens: ['<end_of_turn>', '<eos>'],
    stopMarkers: ['<end_of_turn>', '<turn|>'],
    nativeTools: true,
    reasoning: false,
    promptToolStopMarkers: ['</tool_call>', '<|tool_call_end|>'],
    addBos: true,
    addEos: true,
  },
  {
    id: 'llama',
    family: 'llama',
    pattern: /llama|meta-llama/i,
    templatePatterns: [/<\|start_header_id\|>/, /<\|eot_id\|>/],
    eosTokens: ['<|eot_id|>', '<|end_of_text|>'],
    stopMarkers: ['<|eot_id|>', '<|end_of_text|>', '<|eot|>'],
    nativeTools: true,
    reasoning: false,
    promptToolStopMarkers: ['</tool_call>', '<|tool_call_end|>'],
    addBos: false,
    addEos: false,
  },
  {
    id: 'lfm3',
    family: 'lfm3',
    pattern: /lfm3|lfm-3|lfm2?\.?5/i,
    templatePatterns: [/<\|start_of_turn\|>/, /<\|end_of_turn\|>/],
    eosTokens: ['<|end_of_text|>', '<|end_of_turn|>'],
    stopMarkers: ['<|end_of_text|>', '<|end_of_turn|>'],
    nativeTools: true,
    reasoning: false,
    promptToolStopMarkers: ['</tool_call>'],
    addBos: false,
    addEos: false,
  },
  {
    id: 'granite',
    family: 'granite',
    pattern: /granite/i,
    templatePatterns: [/<\|start_of_role\|>/, /<\|end_of_role\|>/],
    eosTokens: ['<|end_of_text|>', '<|end_of_role|>'],
    stopMarkers: ['<|end_of_text|>', '<|end_of_role|>'],
    nativeTools: true,
    reasoning: true,
    promptToolStopMarkers: ['</tool_call>'],
    addBos: false,
    addEos: false,
  },
  {
    id: 'phi',
    family: 'phi',
    pattern: /phi[-\s]?\d|phi-?4|phi/i,
    templatePatterns: [/<\|end\|>/, /<\|assistant\|>/],
    eosTokens: ['<|end|>', '<|endoftext|>'],
    stopMarkers: ['<|end|>', '<|endoftext|>'],
    nativeTools: true,
    reasoning: false,
    promptToolStopMarkers: ['<|tool_call_end|>', '</tool_call>'],
    addBos: false,
    addEos: false,
  },
  {
    id: 'smollm',
    family: 'smollm',
    pattern: /smollm/i,
    templatePatterns: [/<\|im_start\|>/],
    eosTokens: ['<|im_end|>', '<|endoftext|>'],
    stopMarkers: ['<|im_end|>', '<|endoftext|>'],
    nativeTools: false,
    reasoning: false,
    promptToolStopMarkers: ['</tool_call>', '<|tool_call_end|>'],
    addBos: false,
    addEos: false,
  },
  {
    id: 'mistral',
    family: 'mistral',
    pattern: /mistral|mixtral|ministral|codestral/i,
    templatePatterns: [/\[INST\]/, /\[\/INST\]/],
    eosTokens: ['</s>'],
    stopMarkers: ['</s>', '[INST]', '[/INST]'],
    nativeTools: true,
    reasoning: false,
    promptToolStopMarkers: ['</tool_call>'],
    addBos: true,
    addEos: false,
  },
];

/** Global fallback pool. Never used as a universal list - only when no model/family metadata exists. */
export const FALLBACK_STOP_POOL = [
  '</s>',
  '<|endoftext|>',
  '<|end|>',
  '<|im_end|>',
  '<|eot_id|>',
  '<|end_of_text|>',
  '<end_of_turn>',
];

export type FamilyDetectionInput = {
  modelId?: string | null;
  architecture?: string | null;
  modelName?: string | null;
  chatTemplate?: string | null;
};

/** Finds the bundled family entry matching a model id, architecture or template. */
export function detectTemplateFamily(input: FamilyDetectionInput): TemplatePackEntry | null {
  const names = [input.modelId, input.modelName, input.architecture].filter(Boolean).join(' ');
  const direct = TEMPLATE_PACK.find((entry) => names && entry.pattern.test(names));
  if (direct) return direct;
  const template = input.chatTemplate ?? '';
  if (!template) return null;
  return TEMPLATE_PACK.find((entry) => entry.templatePatterns?.some((pattern) => pattern.test(template))) ?? null;
}

/**
 * Deduplicates and orders stop sequences longest-first so a shorter marker can never cut a longer
 * one in half. Empty strings are dropped. Returns [] only when `stops` had nothing usable.
 */
export function normalizeStopSequences(stops: Array<string | null | undefined>): string[] {
  const unique = new Set<string>();
  for (const stop of stops) {
    if (typeof stop !== 'string') continue;
    const trimmed = stop.trim();
    if (!trimmed) continue;
    unique.add(stop);
  }
  return Array.from(unique).sort((a, b) => b.length - a.length || a.localeCompare(b));
}

export type TemplateValidation = {
  valid: boolean;
  warnings: string[];
  hasTools: boolean;
  hasGenerationPrompt: boolean;
};

/**
 * Cheap sanity checks before accepting a user/model-supplied Jinja template override. We cannot run
 * Jinja here without loading a model, so this catches empty/mismatched structures and tool markup
 * that would be rendered without a closing tag.
 */
export function validateTemplateOverride(template: string | null | undefined): TemplateValidation {
  const warnings: string[] = [];
  if (!template || !template.trim()) {
    return { valid: false, warnings: ['Template is empty'], hasTools: false, hasGenerationPrompt: false };
  }
  const opens = (template.match(/\{%-?\s*(?:if|for|block)\b/g) ?? []).length;
  const closes = (template.match(/\{%-?\s*end(?:if|for|block)\b/g) ?? []).length;
  if (opens !== closes) warnings.push('Template blocks may be unbalanced');
  const hasTools = /\btools\b/.test(template) && /tool_call|tool_calls|<tools>/i.test(template);
  const hasGenerationPrompt = /add_generation_prompt/.test(template);
  if (!hasGenerationPrompt) warnings.push('Template has no add_generation_prompt branch');
  return { valid: warnings.length === 0, warnings, hasTools, hasGenerationPrompt };
}

/**
 * Removes end markers that leaked into a reply after the model stopped. Only sanitises markers at
 * the very end (or standalone blocks) so legitimate content mentioning a marker mid-text survives.
 */
export function stripTrailingStopMarkers(text: string, stops: string[]): string {
  if (!text) return text;
  let result = text;
  for (const stop of normalizeStopSequences(stops)) {
    if (!stop) continue;
    while (result.endsWith(stop)) result = result.slice(0, -stop.length);
    // Some templates append a newline after the end marker.
    while (result.trimEnd() !== result && stops.some((s) => result.trimEnd().endsWith(s))) {
      result = result.trimEnd();
      for (const inner of normalizeStopSequences(stops)) {
        if (result.endsWith(inner)) result = result.slice(0, -inner.length);
      }
    }
  }
  return result;
}
