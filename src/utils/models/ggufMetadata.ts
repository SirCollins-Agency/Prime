import AsyncStorage from '@react-native-async-storage/async-storage';
import * as RNFS from '@dr.pogodin/react-native-fs';
import { loadLlamaModelInfo } from 'llama.rn';

/**
 * Metadata read from a GGUF file's header. Kept in a small, serialisable shape so it can be cached
 * across launches and used offline by the generation-profile resolver, the adaptive context-window
 * calculator and the Offline Readiness panel.
 *
 * `loadLlamaModelInfo` (llama.cpp) already reads the GGUF header without allocating model weights, so
 * this module wraps it instead of duplicating the full binary metadata parser. Everything derived
 * from that raw map lives in `metadataFromGgufInfo`, which is pure and unit-tested.
 */
export type GgufMetadata = {
  path: string;
  size: number;
  /** File modification time (ms) as reported by RNFS, or 0 when unknown. */
  mtime: number;
  architecture: string;
  name: string | null;
  contextLength: number | null;
  embeddingLength: number | null;
  blockCount: number | null;
  fileType: number | null;
  quantization: string | null;
  chatTemplate: string | null;
  chatTemplateHash: string | null;
  hasChatTemplate: boolean;
  eosTokenIds: number[];
  bosTokenIds: number[];
  eosTokenStrings: string[];
  bosTokenStrings: string[];
  addBos: boolean | null;
  addEos: boolean | null;
  /** Best-effort hint from the template text; llama.cpp still reports the authoritative answer after loading. */
  supportsToolsHint: boolean | null;
};

const CACHE_PREFIX = 'prime.ggufMetadata.v1:';
const memoryCache = new Map<string, Promise<GgufMetadata | null>>();

/** Deterministic 32-bit FNV-1a hash, hex encoded. Used to version cached metadata/templates. */
export function hashText(text: string | null | undefined): string {
  if (!text) return '0';
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** GGUF values reach JS as scalars, numeric strings or "[1, 2]" arrays. */
export function parseNumberList(value: unknown): number[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    return value.map(Number).filter(Number.isFinite);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? [value] : [];
  const text = String(value).trim();
  if (!text) return [];
  if (text.startsWith('[') && text.endsWith(']')) {
    return text
      .slice(1, -1)
      .split(',')
      .map((part) => Number(part.trim()))
      .filter(Number.isFinite);
  }
  const single = Number(text);
  return Number.isFinite(single) ? [single] : [];
}

function parseNumber(value: unknown): number | null {
  const numbers = parseNumberList(value);
  return numbers.length ? numbers[0] : null;
}

function parseBool(value: unknown): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0') return false;
  return null;
}

function parseStringList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  const text = String(value).trim();
  if (!text) return [];
  if (text.startsWith('[') && text.endsWith(']')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
    } catch {
      // Fall through to the loose split used for llama.rn's formatted arrays.
    }
  }
  return [text];
}

/** Infers a display quantisation label from the filename (Q4_K_M, Q8_0, IQ3_XXS, ...). */
export function quantFromFilename(path: string): string | null {
  const filename = path.split('/').pop() ?? '';
  const match = filename.match(/\b((?:I?Q\d(?:_[A-Z0-9]+)+)|(?:F16|F32|BF16))\b/i);
  return match ? match[1].toUpperCase() : null;
}

/** True when a chat template appears to contain tool-calling support. */
export function templateSupportsTools(template: string | null | undefined): boolean {
  if (!template) return false;
  return /\btools\b/.test(template) && /tool_call|tool_calls|<tools>|function_call/i.test(template);
}

/** Pure conversion from llama.rn's raw metadata map to our cached shape. */
export function metadataFromGgufInfo(
  info: Record<string, unknown>,
  base: { path: string; size?: number; mtime?: number },
): GgufMetadata {
  const architecture = String(info['general.architecture'] ?? '').trim();
  const get = (key: string) => (architecture ? info[`${architecture}.${key}`] : undefined);
  const chatTemplateValue = info['tokenizer.chat_template'];
  const chatTemplate = typeof chatTemplateValue === 'string' && chatTemplateValue.length ? chatTemplateValue : null;
  const contextLength = parseNumber(get('context_length')) ?? parseNumber(info['llama.context_length']);
  const embeddingLength = parseNumber(get('embedding_length'));
  const blockCount = parseNumber(get('block_count'));
  const fileType = parseNumber(info['general.file_type']);
  const nameValue = info['general.name'];
  const eosTokenIds = [
    ...parseNumberList(get('eos_token_id')),
    ...parseNumberList(info['tokenizer.ggml.eos_token_id']),
  ];
  const bosTokenIds = [
    ...parseNumberList(get('bos_token_id')),
    ...parseNumberList(info['tokenizer.ggml.bos_token_id']),
  ];
  const eosTokenStrings = [
    ...parseStringList(info['tokenizer.ggml.eos_token']),
    ...parseStringList(get('eos_token')),
  ].filter((token) => token.length > 0 && token.length < 128);
  const bosTokenStrings = [
    ...parseStringList(info['tokenizer.ggml.bos_token']),
    ...parseStringList(get('bos_token')),
  ].filter((token) => token.length > 0 && token.length < 128);

  return {
    path: base.path,
    size: Number(base.size) || 0,
    mtime: Number(base.mtime) || 0,
    architecture,
    name: typeof nameValue === 'string' && nameValue ? nameValue : null,
    contextLength: contextLength && contextLength > 0 ? contextLength : null,
    embeddingLength: embeddingLength && embeddingLength > 0 ? embeddingLength : null,
    blockCount: blockCount && blockCount > 0 ? blockCount : null,
    fileType: fileType ?? null,
    quantization: quantFromFilename(base.path),
    chatTemplate,
    chatTemplateHash: chatTemplate ? hashText(chatTemplate) : null,
    hasChatTemplate: !!chatTemplate,
    eosTokenIds: Array.from(new Set(eosTokenIds)),
    bosTokenIds: Array.from(new Set(bosTokenIds)),
    eosTokenStrings: Array.from(new Set(eosTokenStrings)),
    bosTokenStrings: Array.from(new Set(bosTokenStrings)),
    addBos: parseBool(info['tokenizer.ggml.add_bos_token']),
    addEos: parseBool(info['tokenizer.ggml.add_eos_token']),
    supportsToolsHint: chatTemplate ? templateSupportsTools(chatTemplate) : null,
  };
}

function sameSignature(cached: GgufMetadata, size: number, mtime: number): boolean {
  return cached.size === size && cached.mtime === mtime;
}

/**
 * Reads the GGUF metadata for `path`, caching by path + file size + mtime in memory and AsyncStorage.
 * Never throws and never touches the network. Returns null when the file cannot be inspected.
 */
export function readGgufMetadata(path: string): Promise<GgufMetadata | null> {
  const existing = memoryCache.get(path);
  if (existing) return existing;

  const pending = (async () => {
    try {
      if (!path || !(await RNFS.exists(path))) return null;
      const stat = await RNFS.stat(path);
      const size = Number(stat.size) || 0;
      // RNFS reports mtime in seconds on Android/iOS; normalise to ms so the cache key is stable.
      const rawMtime = Number(stat.mtime) || 0;
      const mtime = rawMtime > 0 && rawMtime < 1e12 ? rawMtime * 1000 : rawMtime;

      const cacheKey = `${CACHE_PREFIX}${path}:${size}:${mtime}`;
      try {
        const cachedText = await AsyncStorage.getItem(cacheKey);
        if (cachedText) {
          const cached = JSON.parse(cachedText) as GgufMetadata;
          if (cached && cached.path === path && sameSignature(cached, size, mtime)) return cached;
        }
      } catch {
        // Corrupt/absent cache falls through to a fresh read.
      }

      const info = (await loadLlamaModelInfo(path)) as Record<string, unknown> | null;
      if (!info || typeof info !== 'object') return null;
      const metadata = metadataFromGgufInfo(info, { path, size, mtime });
      AsyncStorage.setItem(cacheKey, JSON.stringify(metadata)).catch(() => {});
      return metadata;
    } catch {
      return null;
    }
  })();

  memoryCache.set(path, pending);
  pending.then((value) => {
    if (!value) memoryCache.delete(path);
  }).catch(() => memoryCache.delete(path));
  return pending;
}

/** Drops the in-memory metadata cache. Used by tests and after re-importing a model file. */
export function clearGgufMetadataMemoryCache() {
  memoryCache.clear();
}
