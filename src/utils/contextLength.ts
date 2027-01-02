import DeviceInfo from 'react-native-device-info';

/** Stored on a workspace to mean "let Prime pick the largest safe context for this model/device". */
export const AUTO_CONTEXT_LENGTH = 0;

/** Hard ceiling for the fallback RAM-derived default. Users can still set a higher value per workspace. */
export const MAX_DEFAULT_CONTEXT_LENGTH = 8192;
/** Used when device memory cannot be read. */
export const FALLBACK_DEFAULT_CONTEXT_LENGTH = 2048;
/** Never auto-select less than this - even a tiny prompt needs a workable window. */
export const MIN_AUTO_CONTEXT_LENGTH = 512;

/**
 * Candidate context sizes in ascending order. Auto mode picks the largest that fits the model's
 * trained context and the device's memory budget - it does not stop at the old 2048 cap.
 */
export const CONTEXT_LENGTH_CANDIDATES = [512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072];

/**
 * Fallback RAM tiers used only when the model's own context/GGUF metadata is unavailable.
 * Kept conservative because it cannot account for model weights without metadata.
 */
const RAM_TIERS: Array<[maxGb: number, contextLength: number]> = [
  [3, 1024],
  [4, 2048],
  [6, 4096],
  [8, 4096],
];

let cached: number | null = null;

export function isAutoContextLength(value: number | null | undefined): boolean {
  return value === null || value === undefined || !Number.isFinite(Number(value)) || Number(value) <= 0;
}

/** Total device RAM in bytes, or null when it cannot be read. */
export function getDeviceTotalRamBytes(): number | null {
  try {
    const bytes = Number(DeviceInfo.getTotalMemorySync());
    return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * Largest candidate context length that fits within the memory budget. `estimateBytes(nCtx)` returns
 * the expected RAM for a chat at that window (weights + KV cache + compute). When the estimate or RAM
 * is unavailable, falls back to the old RAM-tier default (no longer capped at 2048).
 */
export function chooseAutoContextLength({
  modelContextLength,
  totalRamBytes,
  estimateBytes,
  memoryShare = 0.65,
}: {
  /** Trained/declared context length from GGUF metadata or bundled capabilities. */
  modelContextLength?: number | null;
  totalRamBytes?: number | null;
  estimateBytes?: ((nCtx: number) => number) | null;
  /** Share of physical RAM the app may reasonably use for the loaded model + KV cache. */
  memoryShare?: number;
}): number {
  const trained = Number(modelContextLength);
  const ceiling = Number.isFinite(trained) && trained > 0 ? Math.floor(trained) : MAX_DEFAULT_CONTEXT_LENGTH;
  const candidates = CONTEXT_LENGTH_CANDIDATES.filter((size) => size <= ceiling);
  if (ceiling >= MIN_AUTO_CONTEXT_LENGTH && !candidates.includes(ceiling)) candidates.push(ceiling);
  candidates.sort((a, b) => a - b);
  if (!candidates.length) return MIN_AUTO_CONTEXT_LENGTH;

  const ram = Number(totalRamBytes);
  if (!Number.isFinite(ram) || ram <= 0 || !estimateBytes) {
    const tier = getFallbackTier(ram > 0 ? ram / 1e9 : null);
    return Math.max(MIN_AUTO_CONTEXT_LENGTH, Math.min(tier, ceiling));
  }

  const budget = ram * memoryShare;
  let best = candidates[0];
  for (const size of candidates) {
    if (size < MIN_AUTO_CONTEXT_LENGTH) continue;
    try {
      const needed = Number(estimateBytes(size));
      if (Number.isFinite(needed) && needed <= budget) best = size;
      else break;
    } catch {
      break;
    }
  }
  // Even the smallest candidate may exceed a very tight budget - still return the floor so the user
  // gets a working window instead of 0; the low-memory warning covers the risk.
  return Math.max(MIN_AUTO_CONTEXT_LENGTH, Math.min(best, ceiling));
}

function getFallbackTier(totalGb: number | null): number {
  if (totalGb === null) return FALLBACK_DEFAULT_CONTEXT_LENGTH;
  const tier = RAM_TIERS.find(([maxGb]) => totalGb < maxGb);
  return Math.min(tier ? tier[1] : MAX_DEFAULT_CONTEXT_LENGTH, MAX_DEFAULT_CONTEXT_LENGTH);
}

/**
 * Fallback default workspace context length scaled to device RAM. Used only when no model metadata
 * is available; Auto mode resolves a model-derived value once the model is known.
 */
export function getDefaultContextLength(): number {
  if (cached !== null) return cached;
  try {
    const totalGb = DeviceInfo.getTotalMemorySync() / 1000 / 1000 / 1000;
    if (!Number.isFinite(totalGb) || totalGb <= 0) throw new Error('Invalid total memory');
    cached = getFallbackTier(totalGb);
  } catch (e) {
    console.error('Failed to read device memory for default context length:', e);
    cached = FALLBACK_DEFAULT_CONTEXT_LENGTH;
  }
  return cached;
}
