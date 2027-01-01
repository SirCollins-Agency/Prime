import { makePersistable } from 'mobx-persist-store';
import { makeAutoObservable, runInAction } from 'mobx';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeEventEmitter } from 'react-native';

export type StorageKeys =
  'onboarding_welcome_completed' |
  'onboarding_model_selection_completed' |
  'onboarding_survey_completed' |
  'onboarding_data_handling_completed' |
  'llmPreference' |
  'tools' |
  'current_prime_external_connection' |
  'prime_external_connections' |
  'prime_models_v1' |
  'prime_models_migrated_v1' |
  /** Legacy registry key read once during the Prime models migration. */
  'hf_imported_models' |
  'provider_config_cache' |
  'native_config_cache' |
  'memories' |
  'fs_cleanup_last_run' |
  'highlights_last_seen_version' |
  'assistant_auto_listen' |
  'assistant_auto_screenshot' |
  'tool_auto_approvals' |
  'tool_limits' |
  'chatgpt_host_id' |
  'chatgpt_client_id' |
  'chatgpt_plan_notice_seen';

export const GLOBAL_EVENTS = {
  REDIRECT: 'REDIRECT',
  CITATIONS_FOCUSED: 'CITATIONS_FOCUSED',
  /** A chat message was long-pressed - payload is { chat, role } - opens the message actions sheet */
  MESSAGE_ACTIONS_FOCUSED: 'MESSAGE_ACTIONS_FOCUSED',
  /** A text or email draft card wants to pick an app - payload is `{ kind, draft }` - opens the draft sheet */
  DRAFT_FOCUSED: 'DRAFT_FOCUSED',
  /** A compaction marker in the chat was tapped - payload is `{ summary }` - opens the context window sheet on that summary */
  CHAT_SUMMARY_FOCUSED: 'CHAT_SUMMARY_FOCUSED',
  SUBMIT_PROMPT: 'SUBMIT_PROMPT',
  REFRESH_WORKSPACES: 'REFRESH_WORKSPACES',
  CHAT_HISTORY_REFRESHED: 'CHAT_HISTORY_REFRESHED',
  MODEL_DOWNLOAD_STARTED: 'MODEL_DOWNLOAD_STARTED',
  MODEL_DOWNLOAD_COMPLETE: 'MODEL_DOWNLOAD_COMPLETE',
  ONBOARDING_COMPLETED: 'ONBOARDING_COMPLETED',
  ONBOARDING_RESET: 'ONBOARDING_RESET',
  /**
   * Another React root (the Quick Actions card) used the shared LLM provider with its own workspace and
   * has gone away - mounted chat screens re-attach their workspace so RAG and the system prompt are right.
   */
  WORKSPACE_REATTACH_REQUESTED: 'WORKSPACE_REATTACH_REQUESTED',
} as const;

export class UIStore {
  emitter: NativeEventEmitter;
  globalEvents = GLOBAL_EVENTS;

  /** Legacy keys read and removed once by the rebrand migration, or cleared on reset. */
  private static readonly LEGACY_STORAGE_KEYS = [
    'current_anythingllm_external_connection',
    'anythingllm_external_connections',
    'hf_imported_models',
  ] as const;
  private static readonly LEGACY_CONNECTION_MIGRATIONS = [
    ['current_anythingllm_external_connection', 'current_prime_external_connection'],
    ['anythingllm_external_connections', 'prime_external_connections'],
  ] as const;

  static readonly GROUP_KEYS = {
    READY_TO_USE: 'ready_to_use',
    AVAILABLE_TO_DOWNLOAD: 'available_to_download',
  } as const;
  static readonly STORAGE_KEYS: StorageKeys[] = [
    'onboarding_welcome_completed',
    'onboarding_model_selection_completed',
    'onboarding_survey_completed',
    'onboarding_data_handling_completed',
    'llmPreference',
    'tools',
    'current_prime_external_connection',
    'prime_external_connections',
    'prime_models_v1',
    'prime_models_migrated_v1',
    'provider_config_cache',
    'native_config_cache',
    'memories',
    'fs_cleanup_last_run',
    'highlights_last_seen_version',
    'assistant_auto_listen',
    'assistant_auto_screenshot',
    'tool_auto_approvals',
    'tool_limits',
    'chatgpt_host_id',
    'chatgpt_client_id',
    'chatgpt_plan_notice_seen',
  ] as const;

  pageStates = {
    modelsScreen: {
      filters: [] as string[],
      expandedGroups: {
        [UIStore.GROUP_KEYS.READY_TO_USE]: true,
      },
    },
  };

  // This is a flag to auto-navigate to the chat page after loading a model
  autoNavigatetoChat = true;

  displayMemUsage = false;

  benchmarkShareDialog = {
    shouldShow: true,
  };

  storage = AsyncStorage;

  private storageMigration!: Promise<void>;

  session = new Map<string, any>();

  showError(message: string) {
    // TODO: Implement error display logic (e.g., toast, alert, etc.)
    console.error(message);
  }

  constructor() {
    makeAutoObservable(this);
    makePersistable(this, {
      name: 'UIStore',
      properties: [
        'pageStates',
        'autoNavigatetoChat',
        'displayMemUsage',
        'benchmarkShareDialog',
      ],
      storage: AsyncStorage,
    });

    this.emitter = new NativeEventEmitter();
    this.storageMigration = this.migrateLegacyStorage();
  }

  /**
   * One-time move of pre-Prime storage keys. The new key wins when both exist so a partially
   * interrupted migration can be retried safely without losing what the user saved.
   */
  private async migrateLegacyStorage(): Promise<void> {
    try {
      for (const [legacyKey, newKey] of UIStore.LEGACY_CONNECTION_MIGRATIONS) {
        const [[, legacyValue], [, newValue]] = await this.storage.multiGet([legacyKey, newKey]);
        if (legacyValue === null) continue;
        if (newValue === null) await this.storage.setItem(newKey, legacyValue);
        await this.storage.removeItem(legacyKey);
      }
    } catch (error) {
      console.warn('[UIStore] Could not migrate legacy storage keys', error);
    }
  }

  private async ensureStorageMigrated(): Promise<void> {
    await this.storageMigration;
  }

  async removeFromStorage(key: StorageKeys) {
    await this.ensureStorageMigrated();
    return this.storage.removeItem(key);
  }

  async getFromStorage<T>(key: StorageKeys, defaultValue: T): Promise<T> {
    await this.ensureStorageMigrated();
    return this.storage.getItem(key).then((value) => {
      if (value) return JSON.parse(value) as T;
      else return defaultValue as T;
    });
  }

  async setToStorage<T>(key: StorageKeys, value: T) {
    await this.ensureStorageMigrated();
    const result = await this.storage.setItem(key, JSON.stringify(value));
    this.emitter.emit(key, { details: value });
    return result;
  }

  async getAllFromStorage(): Promise<{ [key: string]: any }> {
    await this.ensureStorageMigrated();
    return this.storage.multiGet(UIStore.STORAGE_KEYS)
      .then((result) => {
        return result.map(([key, value]) => {
          return {
            [key]: value,
          };
        });
      });
  }

  setValue<T extends keyof typeof this.pageStates>(
    page: T,
    key: keyof (typeof this.pageStates)[T],
    value: any,
  ) {
    runInAction(() => {
      if (this.pageStates[page]) {
        this.pageStates[page][key] = value;
      } else {
        console.error(`Page '${page}' does not exist in pageStates`);
      }
    });
  }

  setAutoNavigateToChat(value: boolean) {
    runInAction(() => {
      this.autoNavigatetoChat = value;
    });
  }

  setDisplayMemUsage(value: boolean) {
    runInAction(() => {
      this.displayMemUsage = value;
    });
  }

  setBenchmarkShareDialogPreference(shouldShow: boolean) {
    runInAction(() => {
      this.benchmarkShareDialog.shouldShow = shouldShow;
    });
  }

  emitGlobalEvent(event: typeof GLOBAL_EVENTS[keyof typeof GLOBAL_EVENTS], details?: { path: string, params?: object }) {
    this.emitter.emit(event, { ...details });
  }

  async resetAllStorage() {
    await this.ensureStorageMigrated();
    return await this.storage.multiRemove([
      ...UIStore.STORAGE_KEYS,
      ...UIStore.LEGACY_STORAGE_KEYS,
      'prime_models_migrated_v1',
    ]);
  }

  setSessionKey(key: string, value: any, eventToEmit?: typeof GLOBAL_EVENTS[keyof typeof GLOBAL_EVENTS]) {
    this.session.set(key, value);
    if (eventToEmit) this.emitter.emit(eventToEmit, { details: value });
  }

  deleteSessionKey(key: string, eventToEmit?: typeof GLOBAL_EVENTS[keyof typeof GLOBAL_EVENTS]) {
    this.session.delete(key);
    if (eventToEmit) this.emitter.emit(eventToEmit);
  }
}

const uiStore = new UIStore();
export default uiStore;