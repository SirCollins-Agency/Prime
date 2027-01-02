import type { GgufMetadata } from '@/utils/models/ggufMetadata';
import {
  FALLBACK_STOP_POOL,
  detectTemplateFamily,
  normalizeStopSequences,
  type TemplatePackEntry,
} from './templatePack';

export type ToolProtocol = 'native' | 'prompt-fallback' | 'provider';

export type ReasoningProfile = {
  supported: boolean;
  enabled: boolean;
  tokenBudget?: number;
};

export type GenerationProfile = {
  contextWindow: number;
  maxOutputTokens: number;
  effectiveMaxOutput: number;
  stopSequences: string[];
  eosTokenIds?: number[];
  chatTemplate: string | null;
  addBos: boolean;
  addEos: boolean;
  toolProtocol: ToolProtocol;
  reasoning: ReasoningProfile;
  sampling: Record<string, number>;
  /** Where the profile's main values came from - useful for debugging and tests. */
  source: {
    contextLength: 'user' | 'metadata' | 'provider' | 'template-pack' | 'fallback';
    template: 'user' | 'metadata' | 'pack' | 'none';
    toolProtocol: 'runtime' | 'provider' | 'metadata' | 'pack' | 'default';
  };
};

export type GenerationTask = 'chat' | 'long-form' | 'utility' | 'tool-round';

export type ProviderCapabilities = {
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  supportsTools?: boolean | null;
  supportsReasoning?: boolean | null;
  toolProtocol?: ToolProtocol | null;
  chatTemplate?: string | null;
  stopSequences?: string[] | null;
  eosTokenIds?: number[] | null;
  sampling?: Record<string, number> | null;
};

export type GenerationProfileInput = {
  modelId?: string | null;
  modelName?: string | null;
  architecture?: string | null;
  metadata?: GgufMetadata | null;
  /** Authoritative runtime answer from llama.cpp after loading (e.g. `supportsNativeToolCalling`). */
  nativeToolCalling?: boolean | null;
  templateOverride?: {
    chatTemplate?: string | null;
    name?: string | null;
    eosTokens?: string[] | null;
    addBos?: boolean | null;
    addEos?: boolean | null;
  } | null;
  providerCapabilities?: ProviderCapabilities | null;
  task?: GenerationTask;
  deviceMaxContext?: number | null;
  userOverride?: {
    contextWindow?: number | null;
    maxOutputTokens?: number | null;
    stopSequences?: string[] | null;
    addBos?: boolean | null;
    addEos?: boolean | null;
    reasoningEnabled?: boolean | null;
    reasoningBudget?: number | null;
    sampling?: Record<string, number> | null;
  } | null;
};

export const SAFE_FALLBACK_CONTEXT = 2048;
export const MIN_CONTEXT_WINDOW = 512;
export const DEFAULT_SAMPLING: Record<string, number> = {
  temperature: 0.7,
  top_k: 40,
  top_p: 0.95,
  min_p: 0.05,
};

function positiveInt(value: unknown): number | null {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.floor(num);
}

/** Output budget for a task given the model's context window (before user/provider clamps). */
export function defaultMaxOutputForTask(task: GenerationTask, contextWindow: number): number {
  const window = Math.max(MIN_CONTEXT_WINDOW, Math.floor(contextWindow || SAFE_FALLBACK_CONTEXT));
  switch (task) {
    case 'utility':
      return Math.max(64, Math.min(256, Math.floor(window * 0.15)));
    case 'long-form':
      return Math.max(256, Math.min(4096, Math.floor(window * 0.45)));
    case 'tool-round':
      return Math.max(128, Math.min(1024, Math.floor(window * 0.25)));
    case 'chat':
    default:
      return Math.max(256, Math.min(2048, Math.floor(window * 0.35)));
  }
}

function detectReasoningSupport(
  input: GenerationProfileInput,
  family: TemplatePackEntry | null,
  chatTemplate: string | null,
): boolean {
  if (typeof input.providerCapabilities?.supportsReasoning === 'boolean') {
    return input.providerCapabilities.supportsReasoning;
  }
  const names = [input.modelId, input.modelName, input.architecture].filter(Boolean).join(' ');
  if (/qwen3|qwq|deepseek-r|reasoning|thinking|magistral|granite.*(?:reasoning|thinking)/i.test(names)) return true;
  if (family?.reasoning) return true;
  if (chatTemplate && /enable_thinking|reasoning_content|thinking/i.test(chatTemplate)) return true;
  if (input.metadata?.architecture && /qwen3|qwq|deepseek|granite/i.test(input.metadata.architecture)) return true;
  return false;
}

function addToolProtocolStops(stops: string[], family: TemplatePackEntry | null): string[] {
  if (!family) return [...stops, '</tool_call>', '<|tool_call_end|>'];
  return [...stops, ...family.promptToolStopMarkers];
}

/**
 * Resolves a generation profile for one provider/model. Deterministic and network-free.
 *
 * Priority (highest first):
 *  1. explicit user/template override
 *  2. GGUF/tokenizer metadata
 *  3. bundled template/model-family pack
 *  4. provider/model capability metadata
 *  5. task policy
 *  6. safe fallback
 */
export function resolveGenerationProfile(input: GenerationProfileInput = {}): GenerationProfile {
  const task = input.task ?? 'chat';
  const metadata = input.metadata ?? null;
  const provider = input.providerCapabilities ?? null;
  const user = input.userOverride ?? null;
  const override = input.templateOverride ?? null;

  const effectiveModelId = input.modelId ?? metadata?.path ?? null;
  const effectiveArchitecture = input.architecture ?? metadata?.architecture ?? null;
  const family = detectTemplateFamily({
    modelId: effectiveModelId,
    modelName: input.modelName,
    architecture: effectiveArchitecture,
    chatTemplate: override?.chatTemplate ?? metadata?.chatTemplate ?? provider?.chatTemplate ?? null,
  });

  // --- Context window -------------------------------------------------------------------------
  let contextWindow: number;
  let contextSource: GenerationProfile['source']['contextLength'] = 'fallback';
  const userContext = positiveInt(user?.contextWindow);
  const metadataContext = positiveInt(metadata?.contextLength);
  const providerContext = positiveInt(provider?.contextWindow);
  if (userContext) {
    contextWindow = userContext;
    contextSource = 'user';
  } else if (metadataContext) {
    contextWindow = metadataContext;
    contextSource = 'metadata';
  } else if (providerContext) {
    contextWindow = providerContext;
    contextSource = 'provider';
  } else {
    contextWindow = SAFE_FALLBACK_CONTEXT;
    contextSource = 'fallback';
  }
  const deviceMax = positiveInt(input.deviceMaxContext);
  if (deviceMax) contextWindow = Math.min(contextWindow, deviceMax);
  contextWindow = Math.max(MIN_CONTEXT_WINDOW, Math.floor(contextWindow));

  // --- Template / BOS / EOS -------------------------------------------------------------------
  const userTemplate = override?.chatTemplate?.trim() ? override.chatTemplate : null;
  const metadataTemplate = metadata?.chatTemplate ?? null;
  const providerTemplate = provider?.chatTemplate?.trim() ? provider.chatTemplate : null;
  let chatTemplate: string | null = null;
  let templateSource: GenerationProfile['source']['template'] = 'none';
  if (userTemplate) {
    chatTemplate = userTemplate;
    templateSource = 'user';
  } else if (metadataTemplate) {
    chatTemplate = metadataTemplate;
    templateSource = 'metadata';
  } else if (providerTemplate) {
    chatTemplate = providerTemplate;
    templateSource = 'pack';
  }
  const hasTemplate = !!chatTemplate;

  const addBos = override?.addBos ?? user?.addBos
    ?? metadata?.addBos
    ?? (hasTemplate ? false : family?.addBos ?? true);
  const addEos = override?.addEos ?? user?.addEos
    ?? metadata?.addEos
    ?? (hasTemplate ? false : family?.addEos ?? false);

  // --- Tool protocol --------------------------------------------------------------------------
  let toolProtocol: ToolProtocol;
  let toolSource: GenerationProfile['source']['toolProtocol'];
  if (typeof input.nativeToolCalling === 'boolean') {
    toolProtocol = input.nativeToolCalling ? 'native' : 'prompt-fallback';
    toolSource = 'runtime';
  } else if (provider?.toolProtocol) {
    toolProtocol = provider.toolProtocol;
    toolSource = 'provider';
  } else if (metadata?.supportsToolsHint === true || provider?.supportsTools === true) {
    toolProtocol = 'native';
    toolSource = 'metadata';
  } else if (family?.nativeTools && (hasTemplate || provider?.supportsTools !== false)) {
    toolProtocol = 'native';
    toolSource = 'pack';
  } else {
    toolProtocol = 'prompt-fallback';
    toolSource = 'default';
  }
  // A model without any usable template can never use native chat/tool rendering.
  if (toolProtocol === 'native' && input.nativeToolCalling === false) {
    toolProtocol = 'prompt-fallback';
    toolSource = 'runtime';
  }

  // --- Stop sequences -------------------------------------------------------------------------
  // Template override changes recompute stops from scratch instead of mixing families.
  const providerStops = provider?.stopSequences ?? [];
  const userStops = user?.stopSequences ?? [];
  let stopSequences: string[];
  if (userStops.length) {
    stopSequences = [...userStops];
  } else if (override?.eosTokens?.length) {
    stopSequences = [...override.eosTokens];
  } else {
    const studio = [
      ...(metadata?.eosTokenStrings ?? []),
      ...(providerStops ?? []),
      ...(family?.stopMarkers ?? []),
      ...(family?.eosTokens ?? []),
    ];
    stopSequences = studio.length ? studio : FALLBACK_STOP_POOL;
  }
  if (toolProtocol === 'prompt-fallback') {
    stopSequences = addToolProtocolStops(stopSequences, family);
  }
  stopSequences = normalizeStopSequences(stopSequences);

  // --- Output length --------------------------------------------------------------------------
  let maxOutputTokens = positiveInt(user?.maxOutputTokens)
    ?? positiveInt(provider?.maxOutputTokens)
    ?? defaultMaxOutputForTask(task, contextWindow);
  // Never leave less than a tiny exchange in a pathologically small window.
  maxOutputTokens = Math.min(maxOutputTokens, Math.max(64, contextWindow - 64));
  const effectiveMaxOutput = Math.max(
    1,
    Math.min(maxOutputTokens, Math.max(1, contextWindow - Math.min(512, Math.floor(contextWindow * 0.25)))),
  );

  // --- Reasoning ------------------------------------------------------------------------------
  const supported = detectReasoningSupport(input, family, chatTemplate);
  let reasoningEnabled = supported && user?.reasoningEnabled !== false;
  let reasoningBudget: number | undefined;
  if (reasoningEnabled) {
    const budget = positiveInt(user?.reasoningBudget) ?? Math.min(1024, Math.max(128, Math.floor(contextWindow * 0.25)));
    reasoningBudget = budget;
    // A thinking model with almost no context left for an answer usually loops. Disable it for
    // utility calls and tiny windows unless the user explicitly turned it on.
    if ((task === 'utility' || contextWindow <= 1024) && user?.reasoningEnabled !== true) {
      reasoningEnabled = false;
    }
  }

  // --- Sampling -------------------------------------------------------------------------------
  const sampling: Record<string, number> = {};
  for (const [key, value] of Object.entries({
    ...DEFAULT_SAMPLING,
    ...(provider?.sampling ?? {}),
    ...(user?.sampling ?? {}),
  })) {
    if (typeof value === 'number' && Number.isFinite(value)) sampling[key] = value;
  }

  const eosTokenIds = [
    ...new Set([
      ...(provider?.eosTokenIds ?? []),
      ...(metadata?.eosTokenIds ?? []),
    ]),
  ];

  return {
    contextWindow,
    maxOutputTokens,
    effectiveMaxOutput,
    stopSequences,
    ...(eosTokenIds.length ? { eosTokenIds } : {}),
    chatTemplate,
    addBos,
    addEos,
    toolProtocol,
    reasoning: {
      supported,
      enabled: reasoningEnabled,
      ...(reasoningBudget ? { tokenBudget: reasoningBudget } : {}),
    },
    sampling,
    source: {
      contextLength: contextSource,
      template: templateSource,
      toolProtocol: toolSource,
    },
  };
}

const profileCache = new Map<string, GenerationProfile>();
const MAX_PROFILE_CACHE = 64;

/** Stable cache key for a model/template/task combination. */
export function generationProfileCacheKey(input: GenerationProfileInput): string {
  return [
    input.modelId ?? '',
    input.architecture ?? '',
    input.metadata?.chatTemplateHash ?? '',
    input.metadata?.contextLength ?? '',
    input.metadata?.supportsToolsHint ?? '',
    input.metadata?.size ?? '',
    input.templateOverride?.name ?? '',
    input.templateOverride?.chatTemplate?.length ?? '',
    input.nativeToolCalling === null || input.nativeToolCalling === undefined ? '' : String(input.nativeToolCalling),
    input.task ?? 'chat',
    input.userOverride?.contextWindow ?? '',
    input.userOverride?.maxOutputTokens ?? '',
    input.deviceMaxContext ?? '',
  ].join('|');
}

/** Resolves and caches a profile in memory. Call `clearGenerationProfileCache` after a template change if needed. */
export function getGenerationProfile(input: GenerationProfileInput): GenerationProfile {
  const key = generationProfileCacheKey(input);
  const cached = profileCache.get(key);
  if (cached) return cached;
  const profile = resolveGenerationProfile(input);
  if (profileCache.size >= MAX_PROFILE_CACHE) {
    const first = profileCache.keys().next().value;
    if (first) profileCache.delete(first);
  }
  profileCache.set(key, profile);
  return profile;
}

export function clearGenerationProfileCache() {
  profileCache.clear();
}
