import { EMBEDDING_MODEL, resolveDestinationPathFromGGUFUrl } from "@/utils/models/defaults";
import TextSplitter, { TextSplitterConfig } from "@/utils/TextSplitter";
import * as RNFS from '@dr.pogodin/react-native-fs';
import { downloadFileAtomic } from "@/utils/fs/atomicDownload";
import { initLlama, LlamaContext, NativeEmbeddingResult } from "llama.rn";
import Telemetry from "@/utils/Telemetry";

type EmbedderPrefixType = 'query' | 'embed_document';

/**
 * On-device text embedder backed by llama.rn (llama.cpp) running the
 * nomic-embed-text-v1.5 GGUF on the CPU.
 */
export class EmbedderModelMissingError extends Error {
    readonly code = 'EMBEDDER_MODEL_MISSING';
    constructor() {
        super('Embedding model is not downloaded');
        this.name = 'EmbedderModelMissingError';
    }
}

export default class OnDeviceEmbedderProvider {
    static instance: OnDeviceEmbedderProvider;

    /**
     * nomic-embed-text-v1.5 was trained with a 2048 token window (8192 with rope scaling).
     * Our chunks are far smaller than this. For non-causal embedding models llama.cpp
     * requires the whole input to fit in a single ubatch, so batch sizes match n_ctx.
     */
    private CONTEXT_LENGTH = 2048;

    /**
     * According to the llama.cpp documentation:
     * -1: no normalization (default)
     * 0: max absolute int16
     * 1: taxicab (L1)
     * 2: euclidean (L2)
     * >2: p-norm
     */
    private EMBEDDING_NORMALIZATION = -1;
    private EMBED_PREFIXES = {
        // For nomic-embed-text-v1.5-GGUF it has task prefixes for the different tasks.
        // https://huggingface.co/nomic-ai/nomic-embed-text-v1.5
        query: 'search_query: ',
        embed_document: 'search_document: ',
    }

    /** In-flight `embed` calls - a count, not a flag, so one finishing never marks overlapping calls as done. */
    private activeJobs = 0;
    /**
     * Serialises every native call on `context` AND its release. Two embeddings must not decode on one
     * context at once, and llama.rn's `release()` only waits for tasks already running on a worker - a
     * queued embedding can still grab the context pointer after it was deleted (SIGSEGV).
     */
    private contextQueue: Promise<unknown> = Promise.resolve();
    private model = EMBEDDING_MODEL.modelId;
    private modelPath = resolveDestinationPathFromGGUFUrl(EMBEDDING_MODEL.tag);
    private keepAliveTimer: ReturnType<typeof setTimeout> | null = null;
    private keepAliveInterval = 1000 * (60 * 3); // 3 minutes
    /** Hard ceiling on how long one load stays resident, even with back-to-back jobs. */
    private MAX_LOADED_LIFETIME_MS = 1000 * (60 * 15); // 15 minutes
    private loadedAt = 0;
    private unloadWhenIdle = false;
    private context: LlamaContext | null = null;
    private initializing: Promise<boolean> | null = null;

    // Singleton, there are no props so nothing to ever reload.
    // Just keep the singleton instance alive.
    constructor() {
        if (!OnDeviceEmbedderProvider.instance) OnDeviceEmbedderProvider.instance = this;
        return OnDeviceEmbedderProvider.instance;
    }

    private log(text: string, ...args: any[]) {
        console.log(`\x1b[35m[OnDeviceEmbedderProvider]\x1b[0m ${text}`, ...args);
    }

    /**
     * Filesystem check only - true when the embedding model is already on the device. Callers that
     * must not trigger the download (eg: saving a memory) check this before calling `embed`.
     */
    static async isModelDownloaded(): Promise<boolean> {
        try {
            return await RNFS.exists(resolveDestinationPathFromGGUFUrl(EMBEDDING_MODEL.tag));
        } catch {
            return false;
        }
    }

    /**
     * Explicit, user-initiated download of the embedding model. Never called implicitly from
     * `initialize`/`embed` - the app does not download optional packs behind the user's back.
     */
    async downloadModel(onProgress?: (percent: number) => void): Promise<boolean> {
        try {
            this.log('Downloading embedding model...');
            const fileExists = await RNFS.exists(this.modelPath);
            if (fileExists) {
                this.log('Model already exists!');
                return true;
            }
            const directory = this.modelPath.split('/').slice(0, -1).join('/');
            await RNFS.mkdir(directory);

            return downloadFileAtomic({
                fromUrl: EMBEDDING_MODEL.tag,
                toFile: this.modelPath,
                progress: (res) => {
                    const progress = (res.bytesWritten / res.contentLength) * 100;
                    onProgress?.(progress);
                    this.log('progress', progress);
                }
            }).then(() => true).catch(() => false);
        } catch (error) {
            this.log('downloadEmbeddingModel:error', error)
            return false;
        }
    }

    /** Deletes the embedding model from disk and releases the context (user action). */
    async deleteModel(): Promise<boolean> {
        try {
            await this.cleanup();
            if (await RNFS.exists(this.modelPath)) await RNFS.unlink(this.modelPath);
            return true;
        } catch (error) {
            this.log('Failed to delete embedding model', error);
            return false;
        }
    }

    /**
     * Loads the embedding model. Concurrent callers share the same in-flight load
     * so a burst of chunks never creates more than one context.
     * Never downloads: throws a typed error when the model file is missing.
     */
    private async initialize(): Promise<boolean> {
        if (this.context) return true;
        if (this.initializing) return this.initializing;

        this.initializing = (async () => {
            try {
                if (!(await RNFS.exists(this.modelPath))) {
                    throw new EmbedderModelMissingError();
                }
                this.context = await Telemetry.trackNativeModelLoad('embedder', this.modelPath, { n_ctx: this.CONTEXT_LENGTH }, () => initLlama({
                    model: this.modelPath,
                    embedding: true,
                    embd_normalize: this.EMBEDDING_NORMALIZATION,
                    n_ctx: this.CONTEXT_LENGTH,
                    n_batch: this.CONTEXT_LENGTH,
                    n_ubatch: this.CONTEXT_LENGTH,
                    use_mlock: true,
                    use_mmap: true,
                    n_gpu_layers: 0, // CPU only
                }));
                this.loadedAt = Date.now();
                this.unloadWhenIdle = false;
                this.log(`${this.model} loaded`);
                return true;
            } catch (error) {
                console.error('Failed to initialize embedding model:', error);
                throw error;
            } finally {
                this.initializing = null;
            }
        })();
        return this.initializing;
    }

    private keepAlive() {
        if (this.keepAliveTimer) clearTimeout(this.keepAliveTimer);
        this.keepAliveTimer = setTimeout(() => {
            this.keepAliveTimer = null;
            if (!this.activeJobs) {
                this.cleanup();
                return;
            }
            if (Date.now() - this.loadedAt >= this.MAX_LOADED_LIFETIME_MS) {
                // The model has been resident long enough - unload as soon as the current jobs finish
                // instead of extending the timer forever.
                this.log('Embedder reached max loaded lifetime - will unload when idle');
                this.unloadWhenIdle = true;
                return;
            }
            this.log('Cannot cleanup, still working...');
            this.keepAliveTimer = setTimeout(() => this.keepAlive(), this.keepAliveInterval);
        }, this.keepAliveInterval);
    }

    /** Never call from inside a queued task - it would wait on itself. */
    private runExclusive<T>(task: () => Promise<T>): Promise<T> {
        const run = this.contextQueue.catch(() => null).then(task);
        this.contextQueue = run.catch(() => null);
        return run;
    }

    private async unloadModel(): Promise<void> {
        if (this.keepAliveTimer) {
            clearTimeout(this.keepAliveTimer);
            this.keepAliveTimer = null;
        }
        return this.runExclusive(async () => {
            if (!this.context) return;
            this.log('Unloading model');
            const context = this.context;
            this.context = null;
            await context.release();
        });
    }

    /**
     * Wraps a function in a keep alive mechanism. that will allow us to keep extending the keep alive timer
     * for as long as any interations are happening.
     * @param func - The function to wrap.
     * @returns The result of the function.
     */
    private async wrapInKeepAlive(func: () => Promise<any>) {
        try {
            this.activeJobs++;
            this.keepAlive();
            return await func();
        } catch (error) {
            this.log('error running function', error);
            throw error;
        } finally {
            this.activeJobs--;
            if (this.activeJobs === 0 && this.unloadWhenIdle) {
                this.unloadWhenIdle = false;
                this.cleanup().catch(() => {});
            }
        }
    }

    /**
     * Cleans up the embedder.
     */
    async cleanup(): Promise<void> {
        this.log('Cleaning up!');
        await this.unloadModel();
    }

    /**
     * Embeds a single text.
     * @param text - The text to embed.
     * @returns The embedding.
     */
    async embed(text: string, as: 'query' | 'embed_document' = 'query') {
        if (!(await OnDeviceEmbedderProvider.isModelDownloaded())) throw new EmbedderModelMissingError();
        return this.wrapInKeepAlive(() => this.runExclusive(async () => {
            await this.initialize();
            if (!this.context) throw new Error('OnDeviceEmbedderProvider::embed: could not initialize');

            this.keepAlive();
            const prefixedText = `${this.EMBED_PREFIXES[as]}${text}`;
            this.log(`Embedding text with prefix: ${prefixedText}`);
            const msgResult: NativeEmbeddingResult = await this.context.embedding(prefixedText, { embd_normalize: this.EMBEDDING_NORMALIZATION });
            return msgResult.embedding;
        }));
    }

    /**
     * Embeds a batch of texts.
     * @param texts - The texts to embed.
     */
    async embedBatch(texts: string[], as: EmbedderPrefixType = 'query') {
        let embeddings: number[][] = [];
        for (const text of texts) embeddings.push(await this.embed(text, as));
        return embeddings;
    }

    /**
     * Splits the document text into chunks and embeds them.
     * Returns an array of embeddings with their respective metadata.
     *
     * Assumes this is a document that is being embedded for semantic search.
     */
    async splitAndEmbed(documentText: string, options: TextSplitterConfig, as: EmbedderPrefixType = 'embed_document') {
        const textSplitter = new TextSplitter(options);
        let chunks = await textSplitter.splitText(documentText);
        this.log(`Split document into ${chunks.length} ~${chunks[0].length} character chunks`);

        const embeddings = await this.embedBatch(chunks, as);
        return embeddings.map((embedding, index) => ({
            embedding,
            metadata: {
                content: chunks[index]
            }
        }));
    }
}
