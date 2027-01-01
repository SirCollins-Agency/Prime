import { useState, useEffect, useRef } from 'react';
import { Alert, Platform } from 'react-native';
import * as RNFS from '@dr.pogodin/react-native-fs';
import { resolveDestinationPathFromGGUFUrl, resolveModelStoragePath } from '@/utils/models/defaults';
import { useNetInfo } from '@react-native-community/netinfo';
import { formatBytes } from '@/utils/formatters';
import AwaitableAlert from '@/components/AwaitableAlert';
import uiStore from '@/store/UIStore';
import PushNotifications from '@/utils/PushNotifications';
import { activateKeepAwake, deactivateKeepAwake } from '@/utils/keepAwake';
import ImportedModels from '@/utils/models/imported';
import { downloadFileAtomic } from '@/utils/fs/atomicDownload';
import { showToast } from '@/utils/Notification';
import { downloadManager } from '@/services/downloads';
import i18n from '@/i18n';

const UI_PROGRESS_INTERVAL_MS = 250;
const NOTIFICATION_PROGRESS_INTERVAL_MS = 5000;

interface UseModelManagerProps {
  llmPreferences: any;
  fetchLLMPreference: () => Promise<void>;
  LLMProvider?: any;
}

type ActiveDownload = {
  modelName: string;
  modelId: string;
  jobId: number | null;
  cancelled: boolean;
  unsubscribe?: () => void;
};

export default function useModelManager({ llmPreferences, fetchLLMPreference, LLMProvider }: UseModelManagerProps) {
  const netInfo = useNetInfo();
  const [modelDownloadUrl, setModelDownloadUrl] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [isDownloadPaused, setIsDownloadPaused] = useState(false);
  const [downloadedModels, setDownloadedModels] = useState<{ [key: string]: boolean }>({});
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const activeDownload = useRef<ActiveDownload | null>(null);

  // Check which models are downloaded and set initial selection
  useEffect(() => {
    let alive = true;
    async function fetchModels() {
      if (!LLMProvider) return;
      const models = await LLMProvider.availableModels();
      if (!alive) return;
      await updateDownloadedModels(models);
      setSelectedModel(LLMProvider.model || null);
      // Android downloads live in WorkManager and survive an app restart. Reattach to any
      // download that is still running so the UI shows progress and completion.
      if (Platform.OS === 'android' && models?.length) {
        await downloadManager.syncWithActiveDownloads(models);
        if (!alive || activeDownload.current) return;
        const activeModel = models.find((model: any) => downloadManager.isDownloading(model.modelId || model.id));
        if (activeModel) adoptAndroidDownload(activeModel);
      }
    }
    fetchModels();
    return () => { alive = false; };
  }, [LLMProvider]);

  async function updateDownloadedModels(models: any[]) {
    const downloaded: { [key: string]: boolean } = {};
    for (const model of models) {
      const path = resolveModelStoragePath(model);
      downloaded[model.modelId] = !!path && await RNFS.exists(path);
    }
    setDownloadedModels(downloaded);
  }

  function adoptAndroidDownload(model: any) {
    const key = model.modelId || model.id;
    const active: ActiveDownload = {
      modelName: model.name || key,
      modelId: key,
      jobId: null,
      cancelled: false,
    };
    activeDownload.current = active;
    setModelDownloadUrl(model.downloadUrl || null);
    setDownloadProgress(downloadManager.getDownloadProgress(key));
    setIsDownloadPaused(downloadManager.isPaused(key));
    uiStore.setSessionKey('@downloadInProgress', true, uiStore.globalEvents.MODEL_DOWNLOAD_STARTED);

    const cleanup = (markCancelled = false) => {
      if (activeDownload.current !== active) return;
      if (markCancelled) active.cancelled = true;
      active.unsubscribe?.();
      active.unsubscribe = undefined;
      activeDownload.current = null;
      setModelDownloadUrl(null);
      setDownloadProgress(0);
      setIsDownloadPaused(false);
      uiStore.deleteSessionKey('@downloadInProgress', uiStore.globalEvents.MODEL_DOWNLOAD_COMPLETE);
    };

    active.unsubscribe = downloadManager.subscribe(key, {
      onProgress: (_id, progress) => {
        if (activeDownload.current === active) setDownloadProgress(progress.progress);
      },
      onComplete: () => {
        setDownloadedModels(prev => ({ ...prev, [model.modelId]: true }));
        cleanup();
      },
      onError: () => cleanup(),
      onCancelled: () => cleanup(true),
    });
  }

  /**
   * Run the pre-download confirmation checks
   * - Will deny download if there is no internet connection
   * - Will ask to continue download if the model is not a Wi-Fi connection
   * - Will final confirmation before download of model
   * @param model - The model to download
   * @returns True if the model can be downloaded, false otherwise
   */
  async function runPreDownloadConfirmations(model: any): Promise<boolean> {
    const hasKnownSize = typeof model.size === 'number' && Number.isFinite(model.size) && model.size > 0;
    const modelSize = hasKnownSize ? formatBytes(model.size) : null;
    if (!netInfo.isConnected) {
      await AwaitableAlert(
        i18n.t('downloads.no_internet_title'),
        i18n.t('downloads.no_internet_model'),
        { text: i18n.t('common.dismiss'), style: 'default' },
        { text: i18n.t('common.ok'), style: 'default' },
      );
      return false;
    }

    if (netInfo.type !== 'wifi') {
      const ignoreWarning = await AwaitableAlert(
        i18n.t('downloads.data_usage_title'),
        hasKnownSize
          ? i18n.t('downloads.data_usage_model', { size: modelSize })
          : i18n.t('downloads.data_usage_model_unknown_size'),
        { text: i18n.t('common.cancel'), style: 'cancel' },
        { text: i18n.t('downloads.continue_anyway'), style: 'default' },
      );
      if (!ignoreWarning) return false;
    }

    const shouldDownload = await AwaitableAlert(
      i18n.t('downloads.download_model_title'),
      hasKnownSize
        ? i18n.t('downloads.download_model_message', { size: modelSize })
        : i18n.t('downloads.download_model_message_unknown_size'),
      { text: i18n.t('common.cancel'), style: 'cancel' },
      { text: i18n.t('downloads.continue_with_download'), style: 'default' },
    );
    if (!shouldDownload) return false;
    return true;
  }

  /**
   * Streams one file to disk while driving the in-app progress state and the system notification.
   * Used on iOS; Android uses the persistent WorkManager downloader.
   */
  const downloadToStorage = async ({ fromUrl, toFile, title, body }: { fromUrl: string; toFile: string; title: string; body: string }) => {
    const dirPath = toFile.substring(0, toFile.lastIndexOf('/'));
    await RNFS.mkdir(dirPath, { NSURLIsExcludedFromBackupKey: true });
    setDownloadProgress(0);

    const downloadNotificationId = await PushNotifications.send('progress', {
      title,
      body,
      android: {
        progress: {
          indeterminate: true,
        },
      },
    });

    try {
      let lastNotifiedAt = 0;
      await downloadFileAtomic({
        fromUrl,
        toFile,
        progress: res => {
          const progress = Math.round((res.bytesWritten / res.contentLength) * 100);
          setDownloadProgress(progress);
          const now = Date.now();
          if (now - lastNotifiedAt < NOTIFICATION_PROGRESS_INTERVAL_MS) return;
          lastNotifiedAt = now;
          PushNotifications.send('progress', {
            id: downloadNotificationId,
            title,
            body,
            android: {
              progress: {
                current: progress,
                max: 100,
              },
            },
          });
        },
        background: true,
        discretionary: true,
        progressInterval: UI_PROGRESS_INTERVAL_MS,
      }, jobId => {
        const job = activeDownload.current;
        if (!job) return;
        job.jobId = jobId;
        if (job.cancelled) RNFS.stopDownload(jobId);
      });

      setDownloadProgress(100);
    } finally {
      PushNotifications.cancel('progress', downloadNotificationId);
    }
  };

  /**
   * Download a model. The vision projector (mmproj) of a multimodal model is NOT fetched here - the
   * user opts into that from the attachments sheet the first time they want to send an image
   * (see `utils/models/mmproj`).
   */
  const downloadModel = async (model: any, runPrefetchChecks = true) => {
    if (modelDownloadUrl || activeDownload.current) return false;

    const modelKey = model.modelId || model.id;
    const isDownloaded = await checkModelDownloaded(model);
    if (isDownloaded) {
      setDownloadedModels(prev => ({ ...prev, [model.modelId]: true }));
      return await selectModel(model);
    }

    if (Platform.OS === 'android' && downloadManager.isDownloading(modelKey)) return false;

    if (runPrefetchChecks) {
      const approved = await runPreDownloadConfirmations(model);
      if (!approved) return false;
    }

    const storageLocation = resolveModelStoragePath(model);
    if (!storageLocation) {
      Alert.alert(
        i18n.t('downloads.download_failed_title'),
        i18n.t('downloads.download_failed_message'),
        [{ text: i18n.t('common.ok'), style: 'default' }]
      );
      return false;
    }

    setModelDownloadUrl(model.downloadUrl || null);
    setIsDownloadPaused(false);
    const active: ActiveDownload = {
      modelName: model.name || model.modelId,
      modelId: modelKey,
      jobId: null,
      cancelled: false,
    };
    activeDownload.current = active;

    try {
      uiStore.setSessionKey('@downloadInProgress', true, uiStore.globalEvents.MODEL_DOWNLOAD_STARTED);
      if (Platform.OS === 'android') {
        let resolveDone: (() => void) | null = null;
        let rejectDone: ((error: Error) => void) | null = null;
        const done = new Promise<void>((resolve, reject) => {
          resolveDone = resolve;
          rejectDone = reject;
        });
        // A rejected `done` may never be awaited when startDownload itself throws (the native
        // layer emits onError before rejecting). Attach a handler so it can never become an
        // unhandled rejection while the catch below handles the actual error.
        done.catch(() => {});
        active.unsubscribe = downloadManager.subscribe(modelKey, {
          onProgress: (_id, progress) => {
            if (activeDownload.current === active) setDownloadProgress(progress.progress);
          },
          onComplete: () => resolveDone?.(),
          onError: (_id, error) => rejectDone?.(error),
          onCancelled: () => rejectDone?.(new Error('Download cancelled')),
        });
        await downloadManager.startDownload(model, storageLocation);
        await done;
        setDownloadProgress(100);
      } else {
        activateKeepAwake();
        showToast(i18n.t('downloads.keep_app_open'), 'long');
        await downloadToStorage({
          fromUrl: model.downloadUrl,
          toFile: storageLocation,
          title: i18n.t('downloads.notification_downloading_title'),
          body: i18n.t('downloads.notification_downloading_body', { model: model.modelId }),
        });
      }

      setDownloadedModels(prev => ({ ...prev, [model.modelId]: true }));
      PushNotifications.send('primary', {
        title: i18n.t('downloads.notification_complete_title'),
        body: i18n.t('downloads.notification_complete_body', { model: model.modelId }),
      });
      return await selectModel(model);
    } catch (error) {
      if (activeDownload.current?.cancelled || (error as Error)?.message === 'Download cancelled') {
        console.log('Download cancelled by the user');
        return false;
      }
      console.error('Download failed:', error);
      PushNotifications.send('primary', {
        title: i18n.t('downloads.download_failed_title'),
        body: i18n.t('downloads.download_failed_message'),
      });
      // Don't await the alert - a failure that lands while the phone is locked raises it while the activity
      // is paused, it never shows, and awaiting it held the `finally` cleanup (stuck progress bar).
      Alert.alert(
        i18n.t('downloads.download_failed_title'),
        i18n.t('downloads.download_failed_message'),
        [{ text: i18n.t('common.ok'), style: 'default' }]
      );
      return false;
    } finally {
      active.unsubscribe?.();
      active.unsubscribe = undefined;
      if (activeDownload.current === active) activeDownload.current = null;
      setModelDownloadUrl(null);
      setDownloadProgress(0);
      setIsDownloadPaused(false);
      if (Platform.OS !== 'android') deactivateKeepAwake();
      uiStore.deleteSessionKey('@downloadInProgress', uiStore.globalEvents.MODEL_DOWNLOAD_COMPLETE);
    }
  };

  /**
   * Ask to confirm, then stop the in-flight model download. The partial file is removed and
   * `downloadModel` resolves false without the failure alert.
   * @returns True if the download was cancelled
   */
  const cancelDownload = async () => {
    const job = activeDownload.current;
    if (!job) return false;
    const confirmed = await AwaitableAlert(
      i18n.t('downloads.cancel_download_title'),
      i18n.t('downloads.cancel_download_message', { model: job.modelName }),
      { text: i18n.t('downloads.keep_downloading'), style: 'cancel' },
      { text: i18n.t('downloads.cancel_download'), style: 'destructive' },
    );
    if (!confirmed || activeDownload.current !== job) return false;
    job.cancelled = true;
    if (Platform.OS === 'android') {
      const cancelled = await downloadManager.cancelDownload(job.modelId);
      if (!cancelled) {
        // Completion landed before cancellation; let the normal completion flow finish.
        job.cancelled = false;
        return false;
      }
      if (activeDownload.current === job) {
        job.unsubscribe?.();
        job.unsubscribe = undefined;
        activeDownload.current = null;
        setModelDownloadUrl(null);
        setDownloadProgress(0);
        setIsDownloadPaused(false);
      }
    } else if (job.jobId !== null) {
      RNFS.stopDownload(job.jobId);
    }
    return true;
  };

  /**
   * Pause the in-flight Android WorkManager download. The partial `.part` file is kept so
   * `resumeDownload` continues with an HTTP Range request from the same byte.
   */
  const pauseDownload = async () => {
    const job = activeDownload.current;
    if (!job || Platform.OS !== 'android') return false;
    try {
      const paused = await downloadManager.pauseDownload(job.modelId);
      if (paused && activeDownload.current === job) setIsDownloadPaused(true);
      return paused;
    } catch (error) {
      console.error('Failed to pause download:', error);
      return false;
    }
  };

  /** Resume a paused Android download from its partial file. */
  const resumeDownload = async () => {
    const job = activeDownload.current;
    if (!job || Platform.OS !== 'android') return false;
    try {
      const resumed = await downloadManager.resumeDownload(job.modelId);
      if (resumed && activeDownload.current === job) setIsDownloadPaused(false);
      return resumed;
    } catch (error) {
      console.error('Failed to resume download:', error);
      return false;
    }
  };

  const uninstallModel = async (model: any) => {
    const shouldUninstall = await AwaitableAlert(
      i18n.t('downloads.uninstall_model_title'),
      i18n.t('downloads.uninstall_model_message'),
      { text: i18n.t('common.cancel'), style: 'cancel' },
      { text: i18n.t('common.uninstall'), style: 'destructive' },
    );

    if (!shouldUninstall) return false;

    try {
      const path = resolveModelStoragePath(model);
      if (model.isImported) await ImportedModels.remove(model.modelId);
      if (model.mmproj?.downloadUrl) {
        const mmprojPath = resolveDestinationPathFromGGUFUrl(model.mmproj.downloadUrl);
        if (await RNFS.exists(mmprojPath)) await RNFS.unlink(mmprojPath).catch(() => { });
      }
      if (path && await RNFS.exists(path)) {
        await RNFS.unlink(path);

        setDownloadedModels(prev => ({
          ...prev,
          [model.modelId]: false,
        }));

        if (selectedModel === model.modelId) {
          setSelectedModel(null);
          await uiStore.setToStorage('llmPreference', {
            ...llmPreferences,
            config: { ...llmPreferences.config, model: null },
          });
          await fetchLLMPreference();
        }
        return true;
      }
      if (model.isImported && selectedModel === model.modelId) {
        setSelectedModel(null);
        await uiStore.setToStorage('llmPreference', {
          ...llmPreferences,
          config: { ...llmPreferences.config, model: null },
        });
        await fetchLLMPreference();
      }
      return model.isImported === true;
    } catch (error) {
      console.error('Failed to uninstall model:', error);
      return false;
    }
  };

  const selectModel = async (model: { modelId?: string }) => {
    try {
      setSelectedModel(model?.modelId || null);
      await uiStore.setToStorage('llmPreference', {
        provider: llmPreferences?.provider ?? 'native',
        config: { ...llmPreferences.config, model: model?.modelId || null },
      });

      if (model?.modelId !== llmPreferences.config.model) {
        await fetchLLMPreference();
      }
      return true;
    } catch (error) {
      console.error('Failed to select model:', error);
      return false;
    }
  };

  /**
   * Check if a model is downloaded on disk.
   */
  const checkModelDownloaded = async (model: any): Promise<boolean> => {
    const storageLocation = resolveModelStoragePath(model);
    if (!storageLocation) return false;
    return await RNFS.exists(storageLocation);
  };

  return {
    modelDownloadUrl,
    downloadProgress,
    isDownloadPaused,
    canPauseDownload: Platform.OS === 'android',
    downloadedModels,
    selectedModel,
    downloadModel,
    cancelDownload,
    pauseDownload,
    resumeDownload,
    uninstallModel,
    selectModel,
    runPreDownloadConfirmations,
  };
}
