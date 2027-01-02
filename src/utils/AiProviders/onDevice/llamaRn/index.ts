import {
  initLlama,
  LlamaContext,
  type CompletionParams,
  type NativeCompletionResult,
  type TokenData,
} from 'llama.rn';
import * as RNFS from '@dr.pogodin/react-native-fs';
import { Model } from '@/utils/types';
import { defaultModels } from '@/utils/models';
import { resolveDestinationPathFromGGUFUrl } from '@/utils/models/defaults';
import { stops } from '@/utils/chat';
import { ICompleteResponse } from '@/utils/AiProviders/baseOpenAILikeProvider';
import type OnDeviceProvider from '@/utils/AiProviders/onDevice/index';
import { chooseAutoContextLength, getDefaultContextLength, getDeviceTotalRamBytes, isAutoContextLength } from '@/utils/contextLength';
import ContextCompactor, { type CompactionChatMessage, truncateMiddle } from '@/utils/chat/contextCompaction';
import { ContextWindowError, MIN_ON_DEVICE_CONTEXT, isContextLimitError, sanitizeToolMessageSequence } from '@/utils/chat/contextBudget';
import { throwIfAborted } from '@/utils/chat/abort';
import { ChatMemoryEstimate, estimateChatMemory, readGgufShape } from '@/utils/models/memoryEstimate';
import { readGgufMetadata, type GgufMetadata } from '@/utils/models/ggufMetadata';
import { resolveGenerationProfile, type GenerationProfile } from '@/utils/chat/generationProfile';
import { injectToolsIntoMessages, parsePromptToolCalls, stripPromptToolMarkup } from '@/utils/chat/promptTools';
import { stripTrailingStopMarkers } from '@/utils/chat/templatePack';
import { isDraftModel } from '@/utils/models/draftModel';
import Telemetry from '@/utils/Telemetry';
import i18n from '@/i18n';

export type NativeLlamaChatMessage = {
  role: string;
  content: string;
  [key: string]: any;
};

export type ILlamaRnStreamCallback = (token: string) => void;

/** One llama.rn round, with what `runCompletion` worked out around it. */
type RoundResult = NativeCompletionResult & {
  /** The reply was capped to the room left in the window */
  cappedByContext: boolean;
  /** Tokens of the whole rendered prompt, after it was fitted to the window */
  promptTokens: number;
};

export type OnDeviceRuntimeInfo = {
  runtime: 'llama.rn';
  /** ggml devices the context runs on. Always CPU - Hexagon/OpenCL offload is deliberately not used (too slow in practice). */
  devices: string[];
  contextLength: number;
  supportsTools: boolean;
  supportsJinja: boolean;
  /** True when the mmproj projector is loaded and llama.cpp reports vision support for it. */
  supportsVision: boolean;
};

/**
 * On-device GGUF runtime backed by llama.rn (llama.cpp).
 *
 * Owns a single `LlamaContext` for the selected model and handles:
 *  - loading/unloading with an idle keep-alive timer
 *  - keeping the prompt inside the workspace's context window
 *  - native (jinja/chat.cpp) tool calling when the model's template supports it
 */
export default class LlamaRnWrapper {
  /**
   * Context length default is shared with `Workspace` so inference behaves the same when a workspace has no override.
   * Keeping inside the window, in order:
   *  1. `OnDeviceProvider.shapePrompt` swaps the oldest chats for a rolling summary (`compactor`) and caps RAG chunks.
   *  2. `fitMessagesToContext` drops the oldest remaining turns, then shrinks the latest message if it alone overflows.
   *  3. `runCompletion` sizes `n_predict` to the room actually left so the reply ends cleanly instead of shifting.
   *  4. Context shifting is disabled so an overlong prompt is rejected/compacted instead of silently
   *     evicting the start of the conversation.
   */
  /** Fallback RAM-tier window used only before model metadata is available - see src/utils/contextLength.ts */
  static get DEFAULT_CONTEXT_LENGTH(): number {
    return getDefaultContextLength();
  }
  /**
   * llama.rn defaults to -1 (unbounded) which we never want on a phone.
   */
  static DEFAULT_N_PREDICT = 2048;

  /** Prompt-processing batch size. Larger batches are faster but use more memory. */
  static N_BATCH = 512;

  /** How often a stopped round re-sends the stop until llama.rn returns - see `runCompletionUnlocked`. */
  static STOP_REASSERT_INTERVAL_MS = 250;

  /**
   * Share of the context window kept free for the model's answer when trimming history.
   * With a 1024 token window we keep ~350 tokens for the response.
   */
  static RESPONSE_RESERVE_RATIO = 0.35;

  /** Tokens left unused between prompt and reply for template/BOS slack when sizing `n_predict`. */
  static CONTEXT_SAFETY_MARGIN = 16;
  /** Smallest reply we aim to keep when fitting the prompt. The native call never uses more than the room left. */
  static MIN_N_PREDICT = 64;
  /** Kept for compatibility with code/tests that reference it; fitting may shrink below this when required. */
  static MIN_TRUNCATED_MESSAGE_CHARS = 32;
  /** Share of the prompt budget RAG chunks may occupy - they are prepended to the latest user message, which pruning only shrinks as a last resort. */
  static CONTEXT_TEXTS_BUDGET_RATIO = 0.35;
  /** Share of the prompt budget a single tool result may occupy. */
  static TOOL_RESULT_BUDGET_RATIO = 0.25;
  /** Rough English chars-per-token used to turn token budgets into character caps. */
  static CHARS_PER_TOKEN = 3.5;
  /**
   * Cap on the tokens one image may occupy in the prompt. Phones run a 1-2k token window, so a
   * photo must leave room for the system prompt, history and the reply. Images are also downscaled
   * before they reach us (see `useAttachments`), this is the backstop inside llama.cpp.
   */
  static IMAGE_MAX_TOKENS = 512;

  private parent: OnDeviceProvider;
  private model: string;
  private ggufFilePath: string | null = null;
  private context: LlamaContext | null = null;
  /**
   * Serialises every native call on `context` (completion, tokenize, getFormattedChat) AND its release.
   * llama.rn cannot run two completions at once, and its `release()` only waits for tasks already running
   * on a worker - a queued tokenize/completion can still grab the context pointer after it was deleted (SIGSEGV).
   */
  private contextQueue: Promise<unknown> = Promise.resolve();
  private _compactor: { contextLength: number; instance: ContextCompactor } | null = null;
  private metadata: GgufMetadata | null = null;
  private _profile: GenerationProfile | null = null;
  private _profileKey = '';
  private initializing: Promise<boolean> | null = null;
  private keepAliveTimer: ReturnType<typeof setTimeout> | null = null;
  private keepAliveInterval = 1000 * 60 * 5;
  private isGenerating = false;
  /** Set once `initMultimodal` succeeded on the live context and llama.cpp confirmed vision support. */
  private visionEnabled = false;
  /** Set by `requestReload` while a generation is running - honoured before the next completion. */
  private reloadRequested = false;

  constructor({ model, parent }: { model: string; parent: OnDeviceProvider }) {
    this.model = model;
    this.parent = parent;
    this.presetGGUFFilePath();
  }

  log = (text: string, ...args: any[]) => {
    console.log(`\x1b[36m[${this.constructor.name}]\x1b[0m ${text}`, ...args);
  };

  get name() {
    return 'llama.rn';
  }

  get modelDefinition(): Model | undefined {
    return defaultModels.find(model => model.id === this.model) as Model | undefined;
  }

  /** Where the model's mmproj file lives once downloaded (null when the model has no projector). */
  get mmprojFilePath(): string | null {
    return LlamaRnWrapper.mmprojFilePathFor(this.modelDefinition);
  }

  static mmprojFilePathFor(model: Model | undefined): string | null {
    if (!model?.mmproj?.downloadUrl) return null;
    return resolveDestinationPathFromGGUFUrl(model.mmproj.downloadUrl);
  }

  /**
   * Whether a catalog model can take image input right now: it must be flagged with the `vision`
   * capability AND its mmproj projector must already be on disk. Anything else (imported/unknown
   * models, projector not downloaded) is a hard no - we never guess about on-device vision.
   */
  static async modelSupportsVision(modelId: string | null | undefined): Promise<boolean> {
    if (!modelId) return false;
    const definition = defaultModels.find(model => model.id === modelId) as Model | undefined;
    if (!definition?.capabilities?.includes('vision')) return false;
    const mmprojPath = LlamaRnWrapper.mmprojFilePathFor(definition);
    if (!mmprojPath) return false;
    return RNFS.exists(mmprojPath).catch(() => false);
  }

  /** True while the loaded context has a working vision projector. */
  get supportsVision(): boolean {
    return this.visionEnabled;
  }

  /**
   * Drops the loaded context so the next completion rebuilds it - used when the vision projector
   * finishes downloading while the model is already loaded text-only. Never interrupts a running
   * generation: in that case the reload happens right before the next prompt.
   */
  requestReload() {
    if (!this.context) return;
    if (this.isGenerating) {
      this.reloadRequested = true;
      return;
    }
    this.log('Reload requested - unloading so the next prompt picks up the new configuration');
    this.unloadModel().catch((e) => this.log('Failed to unload for reload', e));
  }

  /**
   * Workspace temperature override, or `null` to defer to the model definition's
   * `completionSettings.temperature` and finally llama.rn's own default (0.8, `common_params_sampling::temp`).
   */
  get temperature(): number | null {
    return this.parent.workspace?.temperature ?? null;
  }

  get nPredict() {
    return this._profile?.maxOutputTokens ?? LlamaRnWrapper.DEFAULT_N_PREDICT;
  }

  /** True when the workspace stores Auto context (model/device derived). */
  private get autoContextEnabled(): boolean {
    const ws = this.parent.workspace as any;
    const stored = Number(ws?.contextLength);
    if (ws?.contextLengthAuto === true) return true;
    if (ws?.contextLengthAuto === false) return false;
    // Rows created before the flag existed: 0 or legacy <=2048 values were the RAM default.
    return isAutoContextLength(stored) || (Number.isFinite(stored) && stored > 0 && stored <= 2048);
  }

  get contextLength() {
    const ws = this.parent.workspace as any;
    const stored = Number(ws?.contextLength);
    if (!this.autoContextEnabled && Number.isFinite(stored) && stored > 0) {
      return Math.max(MIN_ON_DEVICE_CONTEXT, Math.floor(stored));
    }
    if (this._profile) return Math.max(MIN_ON_DEVICE_CONTEXT, this._profile.contextWindow);
    if (Number.isFinite(stored) && stored > 0) return Math.max(MIN_ON_DEVICE_CONTEXT, Math.floor(stored));
    return Math.max(MIN_ON_DEVICE_CONTEXT, LlamaRnWrapper.DEFAULT_CONTEXT_LENGTH);
  }

  /**
   * Resolves (and caches) the generation profile for this model: context window (adaptive Auto
   * mode or manual override), output budget, stop sequences, BOS/EOS, tool protocol and
   * reasoning defaults. Reads only local files - never touches the network.
   */
  async generationProfile(): Promise<GenerationProfile> {
    const ws = this.parent.workspace as any;
    const auto = this.autoContextEnabled;
    const manualContext = auto ? null : Number(ws?.contextLength) || null;
    let ggufPath = this.ggufFilePath;
    if (!ggufPath) {
      try {
        ggufPath = await this.determineGgufFilePath();
      } catch {
        ggufPath = null;
      }
    }
    const key = [
      this.model,
      ggufPath ?? '',
      auto ? 'auto' : `manual:${manualContext}`,
      this.context ? String(this.supportsNativeToolCalling) : 'unloaded',
    ].join('|');
    if (this._profile && this._profileKey === key) return this._profile;

    let metadata: GgufMetadata | null = null;
    if (ggufPath) metadata = await readGgufMetadata(ggufPath);
    this.metadata = metadata;

    let autoContext: number | null = null;
    if (auto) {
      try {
        const mmprojPath = this.mmprojFilePath && (await RNFS.exists(this.mmprojFilePath)) ? this.mmprojFilePath : null;
        const [weights, mmproj, shape] = ggufPath
          ? await Promise.all([
              RNFS.stat(ggufPath),
              mmprojPath ? RNFS.stat(mmprojPath) : null,
              readGgufShape(ggufPath),
            ])
          : [null, null, null];
        const weightsBytes = Math.max(0, (Number(weights?.size) || 0) - (this.modelDefinition?.lazyBytes ?? 0));
        const mmprojBytes = Number(mmproj?.size) || 0;
        autoContext = chooseAutoContextLength({
          modelContextLength: metadata?.contextLength ?? null,
          totalRamBytes: getDeviceTotalRamBytes(),
          estimateBytes: (nCtx) => estimateChatMemory({
            weightsBytes,
            mmprojBytes,
            shape,
            nCtx,
            nUbatch: Math.min(LlamaRnWrapper.N_BATCH, nCtx),
          }).total,
        });
      } catch {
        autoContext = chooseAutoContextLength({
          modelContextLength: metadata?.contextLength ?? null,
          totalRamBytes: getDeviceTotalRamBytes(),
        });
      }
    }

    const modelDef = this.modelDefinition;
    const profile = resolveGenerationProfile({
      modelId: this.model,
      modelName: modelDef?.name,
      architecture: metadata?.architecture ?? modelDef?.type ?? null,
      metadata,
      nativeToolCalling: this.context ? this.supportsNativeToolCalling : undefined,
      templateOverride: modelDef?.chatTemplateString
        ? { chatTemplate: modelDef.chatTemplateString }
        : null,
      providerCapabilities: {
        stopSequences: Array.isArray(modelDef?.stopWords)
          ? modelDef!.stopWords
          : modelDef?.stopWords
            ? [String(modelDef.stopWords)]
            : null,
        ...(modelDef?.capabilities?.includes('tool-use') ? { supportsTools: true } : {}),
      },
      task: 'chat',
      deviceMaxContext: auto ? autoContext : undefined,
      userOverride: {
        contextWindow: manualContext,
      },
    });

    this._profile = profile;
    this._profileKey = key;
    return profile;
  }

  /** Tokens kept free for the reply when fitting the prompt. */
  get responseReserve(): number {
    return Math.min(this.nPredict, Math.max(128, Math.floor(this.contextLength * LlamaRnWrapper.RESPONSE_RESERVE_RATIO)));
  }

  /** Tokens the rendered prompt (system + summary + RAG + history + user message + tools) may occupy. */
  get promptBudget(): number {
    return Math.max(64, this.contextLength - this.responseReserve - LlamaRnWrapper.CONTEXT_SAFETY_MARGIN);
  }

  /** Tokens an image may occupy in this model's window. Scaled down on small 512/1024 windows. */
  get imageMaxTokens(): number {
    return Math.max(64, Math.min(LlamaRnWrapper.IMAGE_MAX_TOKENS, Math.floor(this.contextLength * 0.25)));
  }

  /** Character cap applied to each tool result before it is fed back to the model. */
  get maxToolResultChars(): number {
    return Math.floor(this.promptBudget * LlamaRnWrapper.TOOL_RESULT_BUDGET_RATIO * LlamaRnWrapper.CHARS_PER_TOKEN);
  }

  /** Token budget shared by all RAG chunks in one prompt. */
  get contextTextsTokenBudget(): number {
    return Math.floor(this.promptBudget * LlamaRnWrapper.CONTEXT_TEXTS_BUDGET_RATIO);
  }

  /**
   * Rolling-summary compactor bound to this model's window and tokenizer. Rebuilt when the
   * workspace context length changes so its budgets stay in step.
   */
  get compactor(): ContextCompactor {
    if (!this._compactor || this._compactor.contextLength !== this.contextLength) {
      this._compactor = {
        contextLength: this.contextLength,
        instance: new ContextCompactor({
          contextWindow: this.contextLength,
          promptBudget: this.promptBudget,
          countTokens: (messages) => this.countTokens(messages),
          complete: (messages, { maxTokens, signal }) => this.completeUtility(messages, maxTokens, signal),
          owner: this.parent,
          log: (message, ...args) => this.log(message, ...args),
        }),
      };
    }
    return this._compactor.instance;
  }

  get isLoaded() {
    return !!this.context;
  }

  /**
   * Estimated RAM a chat with this model needs (weights, projector, KV cache, compute buffers) at the
   * workspace's context window, and whether it is already loaded. Used by the low-memory warning;
   * returns null when the model file cannot be found.
   */
  async memoryProfile(): Promise<{ estimate: ChatMemoryEstimate; loaded: boolean } | null> {
    try {
      const ggufPath = await this.determineGgufFilePath();
      // Not `availableMmprojPath` - it logs when the projector is missing and this runs on a 15s poll.
      const mmprojPath = this.mmprojFilePath && (await RNFS.exists(this.mmprojFilePath)) ? this.mmprojFilePath : null;
      const [weights, mmproj, shape] = await Promise.all([
        RNFS.stat(ggufPath),
        mmprojPath ? RNFS.stat(mmprojPath) : null,
        readGgufShape(ggufPath),
      ]);
      const nCtx = this.contextLength;
      const estimate = estimateChatMemory({
        weightsBytes: Math.max(0, (Number(weights.size) || 0) - (this.modelDefinition?.lazyBytes ?? 0)),
        mmprojBytes: Number(mmproj?.size) || 0,
        shape,
        nCtx,
        // Same batch sizing as `createContext`.
        nUbatch: Math.min(LlamaRnWrapper.N_BATCH, nCtx),
      });
      return { estimate, loaded: this.isLoaded };
    } catch {
      return null;
    }
  }

  /**
   * True when the loaded model ships a jinja template that knows how to render tools
   * and parse tool calls (Qwen, Gemma 4, Granite, Llama 3.x, ...). When false we do not
   * send tools at all - chat.cpp would otherwise fall back to a generic JSON-only mode.
   */
  get supportsNativeToolCalling() {
    const jinja = this.context?.model?.chatTemplates?.jinja;
    if (!jinja) return false;
    return !!jinja.toolUse || !!jinja.defaultCaps?.tools;
  }

  get runtimeInfo(): OnDeviceRuntimeInfo | null {
    if (!this.context) return null;
    return {
      runtime: 'llama.rn',
      devices: this.context.devices ?? [],
      contextLength: this.contextLength,
      supportsTools: this.supportsNativeToolCalling,
      supportsJinja: this.context.isJinjaSupported(),
      supportsVision: this.visionEnabled,
    };
  }

  /**
   * Presets the gguf file path for extra models we manually support
   * we have to manually set the gguf file path because we may name the model differently
   */
  private presetGGUFFilePath() {
    if (!this.modelDefinition?.ggufFilePath) return;
    this.ggufFilePath = `${RNFS.DocumentDirectoryPath}/models/gguf/${this.modelDefinition.ggufFilePath}`;
  }

  async determineGgufFilePath() {
    if (!this.ggufFilePath) {
      this.log('GGUF file location is not yet set - will find a gguf file in the model directory.');
      let path = `${RNFS.DocumentDirectoryPath}/models/gguf/${this.model}`;

      if (path.endsWith('.gguf')) {
        if (await RNFS.exists(path)) {
          this.ggufFilePath = path;
          this.log(`GGUF file found at ${this.ggufFilePath}`);
          return this.ggufFilePath;
        } else {
          this.log(`GGUF file not found at ${path} - trying to find via subdir`);
          path = path.split('/').slice(0, -1).join('/');
          this.log(`Retrying to find GGUF file in ${path}`);
        }
      }

      const files = await RNFS.readDir(path);
      const ggufFile = files.find(file => file.name.endsWith('.gguf'));
      if (!ggufFile) throw new Error(`LlamaRnWrapper::ggufFilePath: No gguf file found for model ${this.model}`);
      this.ggufFilePath = `${path}/${ggufFile.name}`;
    }
    return this.ggufFilePath;
  }

  /**
   * Loads the model into a llama.cpp context. Safe to call repeatedly - concurrent
   * callers share the same in-flight load.
   */
  async initialize(): Promise<boolean> {
    if (this.context) return true;
    if (this.initializing) return this.initializing;

    this.initializing = (async () => {
      try {
        if (!this.ggufFilePath) await this.determineGgufFilePath();
        if (!this.ggufFilePath) throw new Error(`LlamaRnWrapper::initialize: No gguf file found for model ${this.model}`);

        // Catalog models are known to load. Only files the user added can be a draft.
        if (!this.modelDefinition && (await isDraftModel(this.ggufFilePath))) throw new Error(i18n.t('models.draft_model'));

        // Resolve metadata-driven Auto context/profile before creating the native context.
        await this.generationProfile();
        this.log(`Loading ${this.model} @ ${this.contextLength} context length`);
        const mmprojPath = await this.availableMmprojPath();
        this.context = await this.createContext({ multimodal: !!mmprojPath });
        if (mmprojPath) {
          this.visionEnabled = await this.attachMultimodal(this.context, mmprojPath);
          if (!this.visionEnabled) {
            // Rebuild without the projector so media token positions stay consistent.
            this.log('Vision projector could not be loaded - falling back to a text-only context');
            await this.context.release();
            this.context = await this.createContext({ multimodal: false });
          }
        }
        await this.generationProfile();
        this.log(`${this.name} initialized`, {
          devices: this.context.devices,
          nativeToolCalling: this.supportsNativeToolCalling,
          jinja: this.context.isJinjaSupported(),
          vision: this.visionEnabled,
          contextLength: this.contextLength,
          toolProtocol: this._profile?.toolProtocol,
        });
        return true;
      } catch (error) {
        console.error('Failed to initialize model:', error);
        throw error;
      } finally {
        this.initializing = null;
      }
    })();
    return this.initializing;
  }

  /** The mmproj path for this model if the file has been downloaded, otherwise null. */
  private async availableMmprojPath(): Promise<string | null> {
    const path = this.mmprojFilePath;
    if (!path) return null;
    if (await RNFS.exists(path)) return path;
    this.log(`Model declares a vision projector but ${path} is not downloaded - loading text-only`);
    return null;
  }

  /**
   * Loads the mmproj projector into the context and confirms llama.cpp sees vision support.
   * Never throws - a failed projector just means the model runs text-only.
   * https://github.com/mybigday/llama.rn#multimodal-vision--audio
   */
  private async attachMultimodal(context: LlamaContext, mmprojPath: string): Promise<boolean> {
    try {
      const ok = await context.initMultimodal({
        path: mmprojPath,
        // CPU only, same as the text model - see createContext.
        use_gpu: false,
        image_max_tokens: this.imageMaxTokens,
      });
      if (!ok) return false;
      const support = await context.getMultimodalSupport();
      if (!support.vision) {
        this.log('Projector loaded but reports no vision support - releasing it');
        await context.releaseMultimodal().catch(() => { });
        return false;
      }
      this.log(`Vision projector loaded from ${mmprojPath}`);
      return true;
    } catch (error) {
      this.log('Failed to load vision projector', error);
      return false;
    }
  }

  private async createContext({ multimodal }: { multimodal: boolean }) {
    const nCtx = this.contextLength;
    const details = { source: this.modelDefinition ? 'catalog' : 'imported', model_id: this.model, n_ctx: nCtx, multimodal };
    return Telemetry.trackNativeModelLoad('chat', this.ggufFilePath!, details, () => initLlama({
      model: this.ggufFilePath!,
      n_ctx: nCtx,
      n_batch: Math.min(LlamaRnWrapper.N_BATCH, nCtx),
      n_ubatch: Math.min(LlamaRnWrapper.N_BATCH, nCtx),
      use_mlock: true,
      use_mmap: true,
      // Gemma 4's per-layer embeddings are only looked up by token, so read them from the file as needed instead of
      // loading them. Other models have no such tensor. llama.cpp's default only does this above 4 GiB.
      lazy_mode: 'on',
      // Never shift the KV cache to make room: silently forgetting the start of a conversation is
      // worse than a preflight/retry. `runCompletion` sizes n_predict to the room left, and any
      // unexpected native rejection is retried once with a compact prompt or mapped to ContextWindowError.
      ctx_shift: false,
      // CPU only. The Hexagon NPU / OpenCL backends in llama.cpp are experimental and slower
      // than the CPU path on the phones we target, so we never offload layers.
      n_gpu_layers: 0,
      ...(this.modelDefinition?.chatTemplateString ? { chat_template: this.modelDefinition.chatTemplateString } : {}),
    }));
  }

  /**
   * Sampling params recommended by the model author (from the model definition) that
   * are not user configurable, plus the workspace temperature which wins when it is set.
   * When the workspace temperature is `null` the key is left as the model author's value,
   * or omitted entirely so llama.rn falls back to its native default.
   */
  private get completionParams(): Partial<CompletionParams> {
    const params: Record<string, any> = {};
    if (this.modelDefinition?.completionSettings) {
      for (const [key, value] of Object.entries(this.modelDefinition.completionSettings)) params[key] = value;
    }
    if (this.temperature !== null) params.temperature = this.temperature;
    return params;
  }

  private keepAlive() {
    if (this.keepAliveTimer) {
      clearTimeout(this.keepAliveTimer);
      this.log(`Keep alive timer reset for ${this.keepAliveInterval}ms`);
    } else this.log(`Starting keep alive timer for ${this.keepAliveInterval}ms`);

    this.keepAliveTimer = setTimeout(() => {
      this.keepAliveTimer = null;
      if (this.isGenerating) return this.keepAlive(); // never unload mid-generation
      this.cleanup();
    }, this.keepAliveInterval);
  }

  /**
   * Renders the chat through the model's template and counts the tokens - the same
   * thing llama.rn does internally right before `completion()`.
   */
  private async countPromptTokens(messages: NativeLlamaChatMessage[], tools?: any[]): Promise<number> {
    if (!this.context) throw new Error('LlamaRnWrapper::countPromptTokens: Model not initialized');
    const { enable_thinking } = this.completionParams;
    const formatted = await this.context.getFormattedChat(messages as any, null, {
      jinja: this.context.isJinjaSupported(),
      tools: tools?.length ? tools : undefined,
      tool_choice: tools?.length ? 'auto' : undefined,
      // Must match what `completion()` renders - disabling thinking injects an empty <think> block into the prompt.
      ...(enable_thinking !== undefined ? { enable_thinking } : {}),
    });
    const { tokens } = await this.context.tokenize(formatted.prompt);
    // Images are rendered as a `<__media__>` marker which tokenizes as a few text tokens, so budget each
    // one at the cap handed to the projector instead. Over-estimating only shrinks n_predict a little;
    // under-estimating would overflow a multimodal context, which cannot shift (see createContext).
    const mediaCount = (formatted as { media_paths?: string[] }).media_paths?.length ?? 0;
    return tokens.length + mediaCount * this.imageMaxTokens;
  }

  /** Tokens `messages` render to through the model's chat template. Loads the model if needed. */
  countTokens(messages: CompactionChatMessage[]): Promise<number> {
    return this.runExclusive(async () => {
      if (!this.context) await this.initialize();
      return this.countPromptTokens(messages as any);
    });
  }

  private countText(text: string): Promise<number> {
    return this.runExclusive(async () => {
      if (!this.context) await this.initialize();
      if (!this.context) throw new Error('LlamaRnWrapper::countText: Model not initialized');
      const { tokens } = await this.context.tokenize(text);
      return tokens.length;
    });
  }

  /**
   * Keeps RAG chunks inside their share of the prompt budget. Whole chunks are kept in
   * relevance order; the first one that does not fit is cut to the remaining room and the rest dropped.
   */
  async fitContextTexts(contextTexts: string[]): Promise<string[]> {
    if (!contextTexts.length) return contextTexts;
    const budget = this.contextTextsTokenBudget;
    const kept: string[] = [];
    let used = 0;
    for (const text of contextTexts) {
      const tokens = await this.countText(text);
      if (used + tokens <= budget) {
        kept.push(text);
        used += tokens;
        continue;
      }
      const remaining = budget - used;
      if (remaining >= 48) kept.push(`${text.slice(0, Math.floor(remaining * LlamaRnWrapper.CHARS_PER_TOKEN))}...`);
      break;
    }
    if (kept.length !== contextTexts.length || kept.some((text, i) => text !== contextTexts[i])) {
      this.log(`Fitted ${contextTexts.length} context chunk(s) into a ${budget} token budget - kept ${kept.length}`);
    }
    return kept;
  }

  /**
   * One-off, tool-free completion for housekeeping (eg: context summaries). Queued behind
   * any running generation and never aborted by the user's stop button - only by `signal`.
   * `maxTokens` defaults to `nPredict`.
   */
  async completeUtility(messages: CompactionChatMessage[], maxTokens?: number, signal: AbortSignal | null = null): Promise<string> {
    const result = await this.runCompletion(messages as any, [], undefined, signal, maxTokens ? { nPredict: maxTokens } : {});
    return result.content ?? result.text ?? '';
  }

  /**
   * Fits the complete prompt — including the actual tool schemas — into the window with room left
   * for a reply. Optional content is removed/shrunk in this order:
   *  1. oldest history
   *  2. lower-priority tool definitions
   *  3. image attachments
   *  4. the latest message text
   *  5. the system prompt text
   *
   * It never relies on llama.cpp context shifting. If even an empty-ish prompt cannot fit, it throws
   * a typed ContextWindowError before the native completion path can emit its raw "Context is full".
   */
  async fitMessagesToContext(
    messages: NativeLlamaChatMessage[],
    tools: any[] = [],
    options: { promptBudgetOverride?: number } = {},
  ): Promise<{ messages: NativeLlamaChatMessage[]; tools: any[]; promptTokens: number; dropped: number; trimmed: boolean }> {
    const nCtx = this.contextLength;
    const budget = Math.max(
      LlamaRnWrapper.MIN_N_PREDICT,
      Math.min(options.promptBudgetOverride ?? this.promptBudget, this.promptBudget),
    );

    let working = sanitizeToolMessageSequence(messages.map(message => ({ ...message })) as any[]) as NativeLlamaChatMessage[];
    let currentTools = [...(tools ?? [])];
    let dropped = 0;
    let trimmed = working.length !== messages.length;
    let promptTokens = await this.countPromptTokens(working, currentTools);

    // 1. Remove oldest history groups, always keeping the system prompt and the newest exchange.
    // Assistant tool-call messages and their `tool` results are removed as one unit so trimming can
    // never leave orphan tool results (which chat templates/providers reject).
    while (promptTokens > budget) {
      const start = working[0]?.role === 'system' ? 1 : 0;
      if (start >= working.length - 1) break;
      // Find the end of the oldest group at `start`.
      let end = start + 1;
      const first = working[start] as any;
      if (first?.role === 'assistant' && Array.isArray(first.tool_calls) && first.tool_calls.length > 0) {
        while (end < working.length && working[end]?.role === 'tool') end++;
      }
      // Never remove the last remaining exchange.
      if (end >= working.length) break;
      const removed = end - start;
      working.splice(start, removed);
      dropped += removed;
      trimmed = true;
      working = sanitizeToolMessageSequence(working as any[]) as NativeLlamaChatMessage[];
      promptTokens = await this.countPromptTokens(working, currentTools);
    }
    if (dropped) this.log(`Dropped ${dropped} oldest message(s) to fit ${nCtx} token context (prompt now ${promptTokens} tokens, budget ${budget})`);

    // 2. Keep the largest relevance-ordered prefix of tool schemas that still fits.
    if (promptTokens > budget && currentTools.length) {
      const noToolsTokens = await this.countPromptTokens(working, []);
      if (noToolsTokens > budget) {
        currentTools = [];
        promptTokens = noToolsTokens;
      } else {
        let lo = 1;
        let hi = currentTools.length - 1;
        let bestCount = 0;
        let bestTokens = noToolsTokens;
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          const candidateTokens = await this.countPromptTokens(working, currentTools.slice(0, mid));
          if (candidateTokens <= budget) {
            bestCount = mid;
            bestTokens = candidateTokens;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        const offered = currentTools.length;
        currentTools = currentTools.slice(0, bestCount);
        promptTokens = bestTokens;
        this.log(`Kept ${currentTools.length}/${offered} tool definition(s) to fit the ${budget} token prompt budget`);
      }
      trimmed = true;
    }

    // 3. Remove image parts from newest to oldest until the text-only prompt fits.
    if (promptTokens > budget) {
      for (let i = working.length - 1; i >= 0 && promptTokens > budget; i--) {
        const original = working[i];
        if (!Array.isArray(original.content)) continue;
        const parts = [...original.content];
        while (promptTokens > budget) {
          let imageIndex = -1;
          for (let j = parts.length - 1; j >= 0; j--) {
            if ((parts[j] as any)?.type === 'image_url') { imageIndex = j; break; }
          }
          if (imageIndex === -1) break;
          parts.splice(imageIndex, 1);
          const content = parts.length === 1 && (parts[0] as any)?.type === 'text'
            ? String((parts[0] as any).text ?? '')
            : parts;
          working[i] = { ...original, content } as NativeLlamaChatMessage;
          trimmed = true;
          promptTokens = await this.countPromptTokens(working, currentTools);
        }
      }
      if (trimmed) this.log(`Dropped image attachment(s) to fit the ${budget} token prompt budget`);
    }

    // 4. Shrink the latest message to whatever room remains.
    if (promptTokens > budget) {
      promptTokens = await this.shrinkMessageToBudget(working, working.length - 1, currentTools, budget, promptTokens);
      trimmed = true;
    }

    // 5. Shrink the system prompt only if the core exchange still does not fit.
    if (promptTokens > budget && working[0]?.role === 'system') {
      promptTokens = await this.shrinkMessageToBudget(working, 0, currentTools, budget, promptTokens);
      trimmed = true;
    }

    // Last resort: drop any remaining non-newest messages.
    while (promptTokens > budget && working.length > 1) {
      working.splice(0, 1);
      dropped++;
      promptTokens = await this.countPromptTokens(working, currentTools);
    }

    if (promptTokens > budget) {
      this.log(`Prompt is ${promptTokens} tokens which cannot fit the ${budget} token budget for a ${nCtx} token context`);
      throw new ContextWindowError();
    }

    return { messages: working, tools: currentTools, promptTokens, dropped, trimmed };
  }

  /**
   * Binary-searches the visible length of one message's string content until the rendered prompt
   * fits the budget. Returns the resulting token count.
   */
  private async shrinkMessageToBudget(
    working: NativeLlamaChatMessage[],
    index: number,
    tools: any[],
    budget: number,
    currentTokens: number,
  ): Promise<number> {
    if (index < 0 || index >= working.length) return currentTokens;
    const original = working[index];
    if (typeof original?.content !== 'string' || !original.content.length) return currentTokens;

    const content = original.content;
    const candidateFor = (chars: number) => (chars <= 0 ? '' : truncateMiddle(content, chars));
    let lo = 0;
    let hi = content.length - 1;
    let best = 0;
    let bestTokens = currentTokens;

    // First check the empty-content edge case (template overhead alone may exceed the budget).
    working[index] = { ...original, content: '' } as NativeLlamaChatMessage;
    const emptyTokens = await this.countPromptTokens(working, tools);
    if (emptyTokens > budget) {
      // Even empty content does not fit - leave it empty so the caller's next step (shrinking the
      // system prompt) can run, and report the truthful token count.
      this.log(`${index === 0 ? 'System prompt' : 'Latest message'} cannot fit even when empty (${emptyTokens} > ${budget})`);
      return emptyTokens;
    }

    best = 0;
    bestTokens = emptyTokens;
    lo = 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      working[index] = { ...original, content: candidateFor(mid) } as NativeLlamaChatMessage;
      const tokens = await this.countPromptTokens(working, tools);
      if (tokens <= budget) {
        best = mid;
        bestTokens = tokens;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    working[index] = { ...original, content: candidateFor(best) } as NativeLlamaChatMessage;
    this.log(`Trimmed ${index === 0 ? 'system prompt' : 'latest message'} from ${content.length} to ${String(working[index].content).length} chars to fit the ${budget} token budget`);
    return bestTokens;
  }

  private toCompleteResponse(result: RoundResult): ICompleteResponse {
    // Either llama.cpp filled the window, or we shrank n_predict to the remaining room and the model used all of it.
    const truncatedByContext = !!result.context_full || (!!result.cappedByContext && !!result.stopped_limit && !result.stopped_eos && !result.stopped_word);
    if (truncatedByContext) this.log('Reply hit the context window limit and was cut short. Consider raising the workspace context length.');
    if (result.truncated) this.log('Prompt was truncated by llama.cpp to fit the context window.');
    const visibleContent = result.content ?? result.text ?? '';
    const textResponse = stripTrailingStopMarkers(visibleContent, this._profile?.stopSequences ?? []);
    return {
      // `content` has reasoning/tool call markup already parsed out by chat.cpp; `text` is the raw output.
      textResponse,
      truncatedByContext,
      toolCalls: result.tool_calls?.length ? result.tool_calls : undefined,
      metrics: {
        prompt_tokens: result.timings.prompt_n,
        completion_tokens: result.timings.predicted_n,
        total_tokens: result.timings.prompt_n + result.timings.predicted_n,
        outputTps: result.timings.predicted_per_second,
        duration: result.timings.predicted_ms,
        // `prompt_n` only counts the tokens evaluated after KV cache reuse - the window holds the whole prompt.
        context_tokens: result.promptTokens + result.timings.predicted_n,
      },
    };
  }

  /** Never call from inside a queued task - it would wait on itself. */
  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.contextQueue.catch(() => null).then(task);
    this.contextQueue = run.catch(() => null);
    return run;
  }

  /**
   * One llama.rn round. Rounds are queued so a background context summary and the user's
   * next prompt never hit the single native context at the same time.
   */
  private runCompletion(
    messages: NativeLlamaChatMessage[],
    availableTools: any[] = [],
    onToken?: (data: TokenData) => void,
    signal?: AbortSignal | null,
    options: { nPredict?: number } = {},
  ): Promise<RoundResult> {
    return this.runExclusive(() => this.runCompletionUnlocked(messages, availableTools, onToken, signal, options));
  }

  private async runCompletionUnlocked(
    messages: NativeLlamaChatMessage[],
    availableTools: any[],
    onToken: ((data: TokenData) => void) | undefined,
    signal: AbortSignal | null | undefined,
    options: { nPredict?: number },
  ): Promise<RoundResult> {
    this.keepAlive();
    throwIfAborted(signal); // may have been stopped while queued behind another round
    if (this.reloadRequested) {
      this.reloadRequested = false;
      await this.unloadModelUnlocked();
    }
    if (!this.context) await this.initialize();
    if (!this.context) throw new Error('LlamaRnWrapper::runCompletion: Model not initialized');

    const nativeToolsSupported = this.supportsNativeToolCalling;
    const offersNativeTools = nativeToolsSupported && availableTools.length > 0;
    const offersPromptTools = !nativeToolsSupported && availableTools.length > 0;
    if (offersPromptTools) this.log(`Model template has no native tool support - using prompt-based tool calling for ${availableTools.length} tool(s).`);

    const profile = await this.generationProfile();
    const stopSequences = profile.stopSequences.length ? profile.stopSequences : [...stops];
    const requestedPredict = options.nPredict ?? this.nPredict;
    const sourceMessages = this.dropUnsupportedMedia(messages);

    // The user may have stopped while the model was loading or the prompt was being fitted -
    // never start generating in that case. Once generating, an abort interrupts the native loop.
    throwIfAborted(signal);
    // `completion()` formats the chat (async, slow on low-end CPUs) before the native round starts,
    // and starting it clears llama.rn's stop flag - a stop landing in that window is lost and the
    // whole reply generates anyway. Keep re-sending it (a cheap flag set) until the round returns.
    let stopTimer: ReturnType<typeof setInterval> | null = null;
    const sendStop = () => { this.stop().catch((e) => this.log('Failed to stop generation on abort', e)); };
    const onAbort = () => {
      sendStop();
      stopTimer = setInterval(sendStop, LlamaRnWrapper.STOP_REASSERT_INTERVAL_MS);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    this.isGenerating = true;
    try {
      // A native context rejection despite our own token count is retried once with a much smaller
      // budget and no optional tools. Never surface the native string as a chat reply.
      let budgetOverride: number | undefined;
      let allowTools = availableTools.length > 0;
      let promptToolCall = false;

      for (let attempt = 0; attempt < 2; attempt++) {
        promptToolCall = allowTools && offersPromptTools;
        const preparedMessages = promptToolCall
          ? injectToolsIntoMessages(sourceMessages, availableTools)
          : sourceMessages;
        const fitted = await this.fitMessagesToContext(
          preparedMessages,
          allowTools && offersNativeTools ? availableTools : [],
          { promptBudgetOverride: budgetOverride },
        );
        const { messages: fittedMessages, promptTokens } = fitted;
        const tools = fitted.tools;

        // Ask for no more tokens than the window has left so the reply ends cleanly (stopped_limit)
        // instead of llama.cpp shifting the KV cache and evicting the start of the prompt.
        const room = this.contextLength - promptTokens - LlamaRnWrapper.CONTEXT_SAFETY_MARGIN;
        if (room <= 0) throw new ContextWindowError();
        const nPredict = Math.max(1, Math.min(requestedPredict, room));
        const cappedByContext = nPredict < requestedPredict;
        if (cappedByContext) this.log(`Reply capped at ${nPredict} tokens - prompt uses ${promptTokens} of the ${this.contextLength} token window`);

        let emittedToken = false;
        const guardedOnToken = onToken
          ? (data: TokenData) => {
              emittedToken = true;
              onToken(data);
            }
          : undefined;

        try {
          const result = await this.context.completion(
            {
              messages: fittedMessages as any,
              n_predict: nPredict,
              stop: stopSequences,
              jinja: this.context.isJinjaSupported(),
              // Keep thinking blocks inline - the chat UI already extracts them into the thought chain.
              reasoning_format: 'none',
              ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
              ...this.completionParams,
            },
            guardedOnToken,
          );
          if (promptToolCall && !(result.tool_calls?.length)) {
            const parsed = parsePromptToolCalls(result.content ?? result.text ?? '');
            return {
              ...result,
              content: parsed.content,
              text: parsed.content,
              tool_calls: (parsed.toolCalls.length ? parsed.toolCalls : undefined) as any,
              cappedByContext,
              promptTokens,
            };
          }
          return { ...result, cappedByContext, promptTokens };
        } catch (error) {
          if (attempt === 0 && !emittedToken && isContextLimitError(error)) {
            this.log('Native completion rejected the prompt as too large - retrying once with a compact prompt');
            budgetOverride = Math.max(
              LlamaRnWrapper.MIN_N_PREDICT,
              Math.floor(Math.min(promptTokens, this.promptBudget) * 0.7),
            );
            allowTools = false;
            continue;
          }
          if (isContextLimitError(error)) throw new ContextWindowError();
          throw error;
        }
      }

      throw new ContextWindowError();
    } finally {
      if (stopTimer) clearInterval(stopTimer);
      this.isGenerating = false;
      signal?.removeEventListener('abort', onAbort);
      this.keepAlive();
    }
  }

  /**
   * Without a loaded projector llama.rn cannot tokenize `image_url` parts, so flatten any structured
   * content back to its text. Only reachable when a chat with images is retried after switching to a
   * text-only model - the UI never offers images unless `modelSupportsVision` is true.
   */
  private dropUnsupportedMedia(messages: NativeLlamaChatMessage[]): NativeLlamaChatMessage[] {
    if (this.visionEnabled) return messages;
    let dropped = 0;
    const cleaned = messages.map((message) => {
      if (!Array.isArray(message.content)) return message;
      const parts = message.content as any[];
      const textParts = parts.filter((part) => part?.type === 'text');
      dropped += parts.length - textParts.length;
      return { ...message, content: textParts.map((part) => String(part.text ?? '')).join('\n') };
    });
    if (dropped) this.log(`Dropped ${dropped} media part(s) - this context has no vision projector loaded`);
    return cleaned;
  }

  /**
   * Gets the chat completion from the model.
   * Returns the text response
   */
  async getChatCompletion(messages: NativeLlamaChatMessage[]): Promise<ICompleteResponse> {
    const result = await this.runCompletion(messages);
    return this.toCompleteResponse(result);
  }

  /**
   * Streams the chat completion from the model.
   * Tool calls are rendered/parsed natively by llama.cpp so only the conversational
   * content reaches the UI - the `<tool_call>` markup itself is never streamed.
   */
  async streamGetChatCompletion(
    messages: NativeLlamaChatMessage[],
    callback: ILlamaRnStreamCallback,
    availableTools: any[] = [],
    signal: AbortSignal | null = null,
  ): Promise<ICompleteResponse> {
    let streamed = '';
    let emitted = '';
    // Prompt-based tool calls stream their `<tool_call>` markup through the raw token channel;
    // hide it from the UI while the reply is still being generated.
    const promptToolsActive = availableTools.length > 0 && !this.supportsNativeToolCalling;
    const emitVisible = (raw: string) => {
      const visible = promptToolsActive ? stripPromptToolMarkup(raw) : raw;
      if (visible.length > emitted.length && visible.startsWith(emitted)) {
        const delta = visible.slice(emitted.length);
        emitted = visible;
        if (delta) callback(delta);
      } else if (visible.length && !visible.startsWith(emitted) && !promptToolsActive) {
        callback(visible);
        emitted = visible;
      }
    };
    const result = await this.runCompletion(messages, availableTools, (data: TokenData) => {
      // `content` is the accumulated, parsed assistant text (no tool call markup).
      // When chat.cpp cannot give us a parsed view we fall back to the raw token.
      if (typeof data.content === 'string') {
        if (data.content.length <= streamed.length) return;
        streamed = data.content;
        emitVisible(streamed);
        return;
      }
      if (data.token) {
        streamed += data.token;
        emitVisible(streamed);
      }
    }, signal);
    return this.toCompleteResponse(result);
  }

  /** Interrupts the in-flight generation, if any. */
  async stop(): Promise<void> {
    if (!this.context || !this.isGenerating) return;
    await this.context.stopCompletion();
  }

  /**
   * Releases the context once every queued native call on it has finished. A running generation is
   * interrupted first (as release always did) so unloading never waits out a full reply.
   */
  async unloadModel(): Promise<void> {
    if (this.keepAliveTimer) {
      clearTimeout(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.isGenerating) await this.stop().catch((e) => this.log('Failed to stop generation before unload', e));
    return this.runExclusive(() => this.unloadModelUnlocked());
  }

  private async unloadModelUnlocked(): Promise<void> {
    // A completion queued ahead of us restarts keep-alive in its finally - drop that timer too.
    if (this.keepAliveTimer) {
      clearTimeout(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (!this.context) return;
    this.log('Unloading model');
    const context = this.context;
    this.context = null;
    if (this.visionEnabled) {
      this.visionEnabled = false;
      await context.releaseMultimodal().catch((e) => this.log('Failed to release vision projector', e));
    }
    await context.release();
  }

  async cleanup(): Promise<void> {
    this.log('Cleaning up LlamaRnWrapper');
    await this.unloadModel();
  }
}
