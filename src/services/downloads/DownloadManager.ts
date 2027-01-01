import * as RNFS from '@dr.pogodin/react-native-fs';
import { makeAutoObservable, observable, runInAction } from 'mobx';
import { NativeEventEmitter, NativeModules, Platform } from 'react-native';

import { DownloadEventCallbacks, DownloadJob, DownloadMap, DownloadProgress } from './types';
import { Model } from '@/utils/types';
import { hasEnoughSpaceForBytes } from '@/utils/device';
import { formatBytes } from '@/utils/formatters';
import { resolveModelStoragePath } from '@/utils/models/defaults';
import { downloadFileAtomic } from '@/utils/fs/atomicDownload';

const { DownloadModule } = NativeModules;
const TAG = 'DownloadManager';
const WORKING_RESERVE_BYTES = 16 * 1024 * 1024;

function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'calculating...';
  return seconds >= 60 ? `${Math.ceil(seconds / 60)} minutes` : `${Math.ceil(seconds)} seconds`;
}

type PendingDownloadEvent = {
  type: 'progress' | 'complete' | 'failed' | 'cancelled';
  event: any;
};

export class DownloadManager {
  private downloadJobs: DownloadMap;
  private pendingEvents = new Map<string, PendingDownloadEvent[]>();
  private callbacks: DownloadEventCallbacks = {};
  private modelCallbacks = new Map<string, Set<DownloadEventCallbacks>>();
  private eventEmitter: NativeEventEmitter | null = null;

  constructor() {
    this.downloadJobs = observable.map(new Map());
    makeAutoObservable(this);

    if (Platform.OS === 'android') {
      this.setupAndroidEventListener();
    }
  }

  private keyOf(model: Model): string {
    return (model as Model & { modelId?: string }).modelId || model.id;
  }

  private findJobByDownloadId(downloadId?: string): DownloadJob | undefined {
    if (!downloadId) return undefined;
    return Array.from(this.downloadJobs.values()).find(job => job.downloadId === downloadId);
  }

  private emitStart(modelId: string) {
    this.callbacks.onStart?.(modelId);
    this.modelCallbacks.get(modelId)?.forEach(cb => cb.onStart?.(modelId));
  }

  private emitProgress(modelId: string, progress: DownloadProgress) {
    this.callbacks.onProgress?.(modelId, progress);
    this.modelCallbacks.get(modelId)?.forEach(cb => cb.onProgress?.(modelId, progress));
  }

  private emitComplete(modelId: string) {
    this.callbacks.onComplete?.(modelId);
    this.modelCallbacks.get(modelId)?.forEach(cb => cb.onComplete?.(modelId));
  }

  private emitError(modelId: string, error: Error) {
    this.callbacks.onError?.(modelId, error);
    this.modelCallbacks.get(modelId)?.forEach(cb => cb.onError?.(modelId, error));
  }

  private emitCancelled(modelId: string) {
    this.callbacks.onCancelled?.(modelId);
    this.modelCallbacks.get(modelId)?.forEach(cb => cb.onCancelled?.(modelId));
  }

  /** Subscribe to one model's download without replacing the global store callbacks. */
  subscribe(modelId: string, callbacks: DownloadEventCallbacks): () => void {
    let set = this.modelCallbacks.get(modelId);
    if (!set) {
      set = new Set();
      this.modelCallbacks.set(modelId, set);
    }
    set.add(callbacks);
    return () => {
      const current = this.modelCallbacks.get(modelId);
      if (!current) return;
      current.delete(callbacks);
      if (!current.size) this.modelCallbacks.delete(modelId);
    };
  }

  private setupAndroidEventListener() {
    if (!DownloadModule) {
      console.error(`${TAG}: DownloadModule is not available`);
      return;
    }
    this.eventEmitter = new NativeEventEmitter(DownloadModule);

    this.eventEmitter.addListener('onDownloadProgress', event => {
      if (!this.dispatchEvent({ type: 'progress', event })) this.queuePendingEvent(event?.downloadId, { type: 'progress', event });
    });
    this.eventEmitter.addListener('onDownloadComplete', event => {
      if (!this.dispatchEvent({ type: 'complete', event })) this.queuePendingEvent(event?.downloadId, { type: 'complete', event });
    });
    this.eventEmitter.addListener('onDownloadFailed', event => {
      if (!this.dispatchEvent({ type: 'failed', event })) this.queuePendingEvent(event?.downloadId, { type: 'failed', event });
    });
    this.eventEmitter.addListener('onDownloadCancelled', event => {
      if (!this.dispatchEvent({ type: 'cancelled', event })) this.queuePendingEvent(event?.downloadId, { type: 'cancelled', event });
    });
  }

  private dispatchEvent(entry: PendingDownloadEvent): boolean {
    const downloadId = entry.event?.downloadId;
    if (!downloadId) return true;
    const job = this.findJobByDownloadId(downloadId);
    if (!job) return false;
    switch (entry.type) {
      case 'progress':
        this.applyProgressEvent(job, entry.event);
        break;
      case 'complete':
        this.applyCompleteEvent(job);
        break;
      case 'failed':
        this.applyFailedEvent(job, entry.event);
        break;
      case 'cancelled':
        this.applyCancelledEvent(job);
        break;
    }
    return true;
  }

  private queuePendingEvent(downloadId: unknown, entry: PendingDownloadEvent) {
    if (typeof downloadId !== 'string' || !downloadId) return;
    const queued = this.pendingEvents.get(downloadId) ?? [];
    if (entry.type === 'progress' && queued.length && queued[queued.length - 1].type === 'progress') {
      queued[queued.length - 1] = entry;
    } else {
      queued.push(entry);
    }
    // A terminal event can arrive before the startDownload() promise resolves in JS. Keep the latest
    // events until the job is registered so fast downloads/large progress bursts are never lost.
    if (queued.length > 8) queued.splice(0, queued.length - 8);
    this.pendingEvents.set(downloadId, queued);
  }

  private flushPendingEvents(downloadId?: string) {
    if (!downloadId) return;
    const queued = this.pendingEvents.get(downloadId);
    if (!queued?.length) return;
    this.pendingEvents.delete(downloadId);
    for (const entry of queued) {
      if (!this.dispatchEvent(entry)) break;
      // Once a terminal event is applied the job is gone; drop any later queued events.
      if (entry.type !== 'progress') break;
    }
  }

  private applyProgressEvent(job: DownloadJob, event: any) {
    const now = Date.now();
    const timeDiff = Math.max(0.001, (now - job.lastUpdateTime) / 1000);
    const bytesDiff = Math.max(0, event.bytesWritten - job.lastBytesWritten);
    const instantSpeed = bytesDiff / timeDiff;
    const previousSpeed = job.state.progress?.rawSpeed ?? 0;
    // Smooth bursts from progress batches without hiding real slowdowns.
    const speedBps = previousSpeed > 0 ? previousSpeed * 0.65 + instantSpeed * 0.35 : instantSpeed;
    const totalBytes = Number(event.totalBytes) || job.state.progress?.bytesTotal || 0;
    const remainingBytes = Math.max(0, totalBytes - event.bytesWritten);
    const etaSeconds = speedBps > 0 ? remainingBytes / speedBps : 0;
    const progressValue = totalBytes > 0
      ? Math.min(100, (event.bytesWritten / totalBytes) * 100)
      : Number(event.progress) || 0;

    const progress: DownloadProgress = {
      bytesDownloaded: event.bytesWritten,
      bytesTotal: totalBytes,
      progress: progressValue,
      speed: `${formatBytes(Math.round(speedBps))}/s`,
      eta: formatEta(etaSeconds),
      rawSpeed: speedBps,
      rawEta: etaSeconds,
    };

    job.state.progress = progress;
    job.lastBytesWritten = event.bytesWritten;
    job.lastUpdateTime = now;
    this.emitProgress(this.keyOf(job.model), progress);
  }

  private clearPendingEvents(downloadId?: string) {
    if (downloadId) this.pendingEvents.delete(downloadId);
  }

  private applyCompleteEvent(job: DownloadJob) {
    this.clearPendingEvents(job.downloadId);
    const total = job.state.progress?.bytesTotal || 0;
    job.state.isDownloading = false;
    job.state.isPaused = false;
    job.state.progress = {
      bytesDownloaded: total,
      bytesTotal: total,
      progress: 100,
      speed: '0 B/s',
      eta: '0 sec',
      rawSpeed: 0,
      rawEta: 0,
    };
    runInAction(() => this.downloadJobs.delete(this.keyOf(job.model)));
    this.emitComplete(this.keyOf(job.model));
  }

  private applyFailedEvent(job: DownloadJob, event: any) {
    this.clearPendingEvents(job.downloadId);
    const error = new Error(event.error || 'Download failed');
    job.state.error = error;
    job.state.isDownloading = false;
    job.state.isPaused = false;
    runInAction(() => this.downloadJobs.delete(this.keyOf(job.model)));
    this.emitError(this.keyOf(job.model), error);
  }

  private applyCancelledEvent(job: DownloadJob) {
    this.clearPendingEvents(job.downloadId);
    job.state.isDownloading = false;
    job.state.isPaused = false;
    runInAction(() => this.downloadJobs.delete(this.keyOf(job.model)));
    this.emitCancelled(this.keyOf(job.model));
  }

  setCallbacks(callbacks: DownloadEventCallbacks) {
    this.callbacks = callbacks;
  }

  isDownloading(modelId: string): boolean {
    return this.downloadJobs.has(modelId);
  }

  getDownloadProgress(modelId: string): number {
    return this.downloadJobs.get(modelId)?.state.progress?.progress || 0;
  }

  isPaused(modelId: string): boolean {
    return !!this.downloadJobs.get(modelId)?.state.isPaused;
  }

  async startDownload(model: Model, destinationPath: string, authToken?: string | null): Promise<void> {
    const modelKey = this.keyOf(model);
    if (this.isDownloading(modelKey)) return;
    if (!model.downloadUrl) throw new Error('Model has no download URL');

    const expectedSize = Number(model.size);
    if (Number.isFinite(expectedSize) && expectedSize > 0) {
      const enough = await hasEnoughSpaceForBytes(expectedSize, WORKING_RESERVE_BYTES);
      if (!enough) throw new Error('Not enough storage space to download the model');
    }

    const dirPath = destinationPath.substring(0, destinationPath.lastIndexOf('/'));
    if (dirPath) await RNFS.mkdir(dirPath).catch(() => {});

    if (Platform.OS === 'ios') {
      await this.startIOSDownload(model, destinationPath, authToken);
    } else {
      await this.startAndroidDownload(model, destinationPath, authToken);
    }
  }

  private async startIOSDownload(model: Model, destinationPath: string, authToken?: string | null): Promise<void> {
    const modelKey = this.keyOf(model);
    const job: DownloadJob = {
      model,
      state: { isDownloading: true, isPaused: false, progress: null, error: null },
      destination: destinationPath,
      lastBytesWritten: 0,
      lastUpdateTime: Date.now(),
    };
    runInAction(() => this.downloadJobs.set(modelKey, job));
    this.emitStart(modelKey);

    try {
      await downloadFileAtomic({
        fromUrl: model.downloadUrl!,
        toFile: destinationPath,
        background: true,
        discretionary: false,
        progressInterval: 800,
        headers: { ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
        progress: res => {
          if (!this.downloadJobs.has(modelKey)) return;
          const currentTime = Date.now();
          const timeDiff = Math.max(0.001, (currentTime - job.lastUpdateTime) / 1000);
          const bytesDiff = Math.max(0, res.bytesWritten - job.lastBytesWritten);
          const speedBps = bytesDiff / timeDiff;
          const total = res.contentLength || job.state.progress?.bytesTotal || Number(model.size) || 0;
          const etaSeconds = speedBps > 0 ? Math.max(0, total - res.bytesWritten) / speedBps : 0;
          const progress: DownloadProgress = {
            bytesDownloaded: res.bytesWritten,
            bytesTotal: total,
            progress: total > 0 ? (res.bytesWritten / total) * 100 : 0,
            speed: `${formatBytes(Math.round(speedBps))}/s`,
            eta: formatEta(etaSeconds),
            rawSpeed: speedBps,
            rawEta: etaSeconds,
          };
          job.state.progress = progress;
          job.lastBytesWritten = res.bytesWritten;
          job.lastUpdateTime = currentTime;
          this.emitProgress(modelKey, progress);
        },
      }, jobId => {
        job.jobId = jobId;
        if (!this.downloadJobs.has(modelKey)) RNFS.stopDownload(jobId);
      });

      if (this.downloadJobs.has(modelKey)) {
        job.state.isDownloading = false;
        job.state.progress = {
          bytesDownloaded: Number(model.size) || 0,
          bytesTotal: Number(model.size) || 0,
          progress: 100,
          speed: '0 B/s',
          eta: '0 sec',
          rawSpeed: 0,
          rawEta: 0,
        };
        runInAction(() => this.downloadJobs.delete(modelKey));
        this.emitComplete(modelKey);
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      if (this.downloadJobs.has(modelKey)) {
        job.state.error = err;
        job.state.isDownloading = false;
        runInAction(() => this.downloadJobs.delete(modelKey));
        this.emitError(modelKey, err);
      }
      throw err;
    }
  }

  private async startAndroidDownload(model: Model, destinationPath: string, authToken?: string | null): Promise<void> {
    if (!DownloadModule) throw new Error('Android download module is not available');
    const modelKey = this.keyOf(model);
    const job: DownloadJob = {
      model,
      state: { isDownloading: true, isPaused: false, progress: null, error: null },
      destination: destinationPath,
      lastBytesWritten: 0,
      lastUpdateTime: Date.now(),
    };

    try {
      const response = await DownloadModule.startDownload(model.downloadUrl!, {
        destination: destinationPath,
        networkType: 'ANY',
        priority: 1,
        progressInterval: 1000,
        expectedSize: Number.isFinite(Number(model.size)) && Number(model.size) > 0 ? Number(model.size) : 0,
        ...(authToken ? { authToken } : {}),
      });
      job.downloadId = response.downloadId;
      runInAction(() => this.downloadJobs.set(modelKey, job));
      this.emitStart(modelKey);
      this.flushPendingEvents(response.downloadId);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      job.state.error = err;
      job.state.isDownloading = false;
      this.emitError(modelKey, err);
      throw err;
    }
  }

  async cancelDownload(modelId: string): Promise<boolean> {
    const job = this.downloadJobs.get(modelId);
    if (!job) return false;
    let completionWon = false;
    try {
      if (Platform.OS === 'ios') {
        if (job.jobId) RNFS.stopDownload(job.jobId);
      } else if (Platform.OS === 'android' && DownloadModule) {
        if (!job.downloadId) return false;
        const cancelled = await DownloadModule.cancelDownload(job.downloadId);
        if (cancelled === false) {
          // The worker finalized before the cancel landed; keep the job so its completion event
          // can finish the flow and leave the downloaded file intact.
          completionWon = true;
          return false;
        }
      }
      // The native cancel removes the destination and `.part` for Android; iOS atomic download
      // removes `.part` itself. Also clean a stale partial/final path defensively.
      if (job.destination) {
        await RNFS.unlink(`${job.destination}.part`).catch(() => {});
        if (Platform.OS === 'ios') await RNFS.unlink(job.destination).catch(() => {});
      }
      return true;
    } catch (error) {
      console.error(`${TAG}: Error cancelling download for ${modelId}`, error);
      return true;
    } finally {
      if (!completionWon) {
        this.clearPendingEvents(job.downloadId);
        job.state.isDownloading = false;
        job.state.isPaused = false;
        const stillThere = this.downloadJobs.get(modelId) === job;
        if (stillThere) runInAction(() => this.downloadJobs.delete(modelId));
        if (stillThere) this.emitCancelled(modelId);
      }
    }
  }

  async pauseDownload(modelId: string): Promise<boolean> {
    const job = this.downloadJobs.get(modelId);
    if (!job || Platform.OS !== 'android' || !DownloadModule || !job.downloadId) return false;
    const paused = await DownloadModule.pauseDownload(job.downloadId);
    // The worker may have completed just before the pause landed; the native side then returns
    // false and its completion event is still on the way instead of leaving a stale paused job.
    if (paused === false) return false;
    if (this.downloadJobs.get(modelId) !== job) return false;
    job.state.isPaused = true;
    return true;
  }

  async resumeDownload(modelId: string): Promise<boolean> {
    const job = this.downloadJobs.get(modelId);
    if (!job || Platform.OS !== 'android' || !DownloadModule || !job.downloadId) return false;
    const resumed = await DownloadModule.resumeDownload(job.downloadId);
    if (resumed === false) return false;
    if (this.downloadJobs.get(modelId) !== job) return false;
    job.state.isPaused = false;
    return true;
  }

  async retryDownload(modelId: string): Promise<boolean> {
    const job = this.downloadJobs.get(modelId);
    if (!job || Platform.OS !== 'android' || !DownloadModule || !job.downloadId) return false;
    const retried = await DownloadModule.retryDownload(job.downloadId);
    if (retried === false) return false;
    if (this.downloadJobs.get(modelId) !== job) return false;
    job.state.isPaused = false;
    return true;
  }

  cleanup() {
    if (Platform.OS === 'android' && this.eventEmitter) {
      this.eventEmitter.removeAllListeners('onDownloadProgress');
      this.eventEmitter.removeAllListeners('onDownloadComplete');
      this.eventEmitter.removeAllListeners('onDownloadFailed');
      this.eventEmitter.removeAllListeners('onDownloadCancelled');
    }
    this.downloadJobs.clear();
    this.pendingEvents.clear();
    this.modelCallbacks.clear();
  }

  /**
   * Restores active WorkManager downloads into the JS map after a cold start. Reattaching the
   * observer resumes progress events, and matching by URL or destination supports imported models
   * whose catalog entry is not in the persisted ModelStore list.
   */
  syncWithActiveDownloads = async (models: Model[]): Promise<void> => {
    if (Platform.OS !== 'android' || !DownloadModule) return;
    try {
      const activeDownloads = await DownloadModule.getActiveDownloads();
      for (const download of activeDownloads || []) {
        const existing = this.findJobByDownloadId(download.id);
        if (existing) {
          existing.state.isPaused = download.status === 'PAUSED';
          continue;
        }
        const model = models.find(m => m.downloadUrl === download.url) || models.find(m => {
          if (!m.downloadUrl) return false;
          const destination = this.destinationForModel(m);
          return destination && destination === download.destination;
        });
        if (!model) continue;

        const bytesWritten = Number(download.bytesWritten) || 0;
        const totalBytes = Number(download.totalBytes) || Number(model.size) || 0;
        const progressValue = Number.isFinite(Number(download.progress))
          ? Number(download.progress)
          : totalBytes > 0 ? (bytesWritten / totalBytes) * 100 : 0;
        const job: DownloadJob = {
          model,
          downloadId: download.id,
          state: {
            isDownloading: true,
            isPaused: download.status === 'PAUSED',
            progress: {
              bytesDownloaded: bytesWritten,
              bytesTotal: totalBytes,
              progress: progressValue,
              speed: '0 B/s',
              eta: 'calculating...',
              rawSpeed: 0,
              rawEta: 0,
            },
            error: null,
          },
          destination: download.destination,
          lastBytesWritten: bytesWritten,
          lastUpdateTime: Date.now(),
        };
        const key = this.keyOf(model);
        runInAction(() => this.downloadJobs.set(key, job));
        this.emitStart(key);
        if (job.state.progress) this.emitProgress(key, job.state.progress);
        this.flushPendingEvents(download.id);
        await DownloadModule.reattachDownloadObserver(download.id).catch((error: unknown) => {
          console.error(`${TAG}: Error reattaching observer for ${download.id}`, error);
        });
      }
    } catch (error) {
      console.error(`${TAG}: Error syncing download jobs`, error);
    }
  };

  private destinationForModel(model: Model): string | null {
    return resolveModelStoragePath(model as Model & { modelId?: string }) || null;
  }
}
