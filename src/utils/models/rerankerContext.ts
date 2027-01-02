import { initLlama, LlamaContext } from 'llama.rn';
import * as RNFS from '@dr.pogodin/react-native-fs';
import { RERANKER_MODEL, resolveDestinationPathFromGGUFUrl } from './defaults';
import Telemetry from '@/utils/Telemetry';

/**
 * Shared, lazy llama.rn context for the optional cross-encoder reranker model
 * (`jina-reranker-v1-tiny-en`, ~37 MB).
 *
 * - Never downloads the model. Callers check/request the download explicitly in Settings or the
 *   Offline Readiness panel. Selection paths simply fall back when the file is missing.
 * - Reuses one loaded context across tool and document reranks instead of loading/unloading the
 *   model on every call, and unloads it after an idle period so it does not pin memory forever.
 * - Serialises native calls on the single context, matching the llama.rn safety rule used by the
 *   chat runtime and embedder.
 */
const LLAMA_POOLING_TYPE_RANK = 'rank' as const;
const IDLE_UNLOAD_MS = 1000 * 120;
const RERANK_CONTEXT_LENGTH = 512;

class RerankerContext {
  private context: LlamaContext | null = null;
  private initializing: Promise<LlamaContext> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly modelPath = resolveDestinationPathFromGGUFUrl(RERANKER_MODEL.tag);

  get path() {
    return this.modelPath;
  }

  private log(text: string, ...args: any[]) {
    console.log(`\x1b[36m[RerankerContext]\x1b[0m ${text}`, ...args);
  }

  /** True only when the reranker GGUF is already on disk. Never downloads. */
  async isModelReady(): Promise<boolean> {
    try {
      return await RNFS.exists(this.modelPath);
    } catch {
      return false;
    }
  }

  private async ensureContext(): Promise<LlamaContext> {
    if (this.context) return this.context;
    if (this.initializing) return this.initializing;
    this.initializing = (async () => {
      try {
        if (!(await this.isModelReady())) throw new Error('Reranker model is not downloaded');
        const context = await Telemetry.trackNativeModelLoad('reranker', this.modelPath, { n_ctx: RERANK_CONTEXT_LENGTH }, () => initLlama({
          model: this.modelPath,
          embedding: true,
          pooling_type: LLAMA_POOLING_TYPE_RANK,
          n_ctx: RERANK_CONTEXT_LENGTH,
          n_batch: RERANK_CONTEXT_LENGTH,
          n_ubatch: RERANK_CONTEXT_LENGTH,
          use_mlock: true,
          use_mmap: true,
          n_gpu_layers: 0,
        }));
        this.context = context;
        return context;
      } finally {
        this.initializing = null;
      }
    })();
    return this.initializing;
  }

  private scheduleIdleUnload() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.release().catch(() => {});
    }, IDLE_UNLOAD_MS);
  }

  /** Releases the loaded context once every queued call finishes. */
  async release(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    return this.runExclusive(async () => {
      if (!this.context) return;
      const context = this.context;
      this.context = null;
      try {
        await context.release();
        this.log('Reranker context released');
      } catch (error) {
        this.log('Failed to release reranker context', error);
      }
    });
  }

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.catch(() => null).then(task);
    this.queue = run.catch(() => null);
    return run;
  }

  /**
   * Reranks `documents` against `query`. Returns null when the model is not downloaded or ranking
   * fails, so callers fall back without any download.
   */
  async rerank(query: string, documents: string[]): Promise<{ index: number; score: number }[] | null> {
    if (!documents.length) return [];
    if (!(await this.isModelReady())) return null;
    return this.runExclusive(async () => {
      try {
        const context = await this.ensureContext();
        const result = await context.rerank(query, documents);
        this.scheduleIdleUnload();
        return result.map((entry) => ({ index: entry.index, score: entry.score }));
      } catch (error) {
        this.log('Rerank failed', error);
        return null;
      }
    });
  }

  /** Test hook: drops state without touching native code. */
  resetForTests() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.context = null;
    this.initializing = null;
    this.queue = Promise.resolve();
  }
}

export const rerankerContext = new RerankerContext();
export default rerankerContext;
