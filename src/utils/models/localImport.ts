import { NativeEventEmitter, NativeModules, Platform } from 'react-native';
import DeviceInfo from 'react-native-device-info';
import * as RNFS from '@dr.pogodin/react-native-fs';
import { Buffer } from 'buffer';
import { pick, isErrorWithCode, errorCodes } from '@react-native-documents/picker';
import ImportedModels, { ImportedModel } from '@/utils/models/imported';
import i18n from '@/i18n';

const { StorageModule } = NativeModules;
const GGUF_ROOT = `${RNFS.DocumentDirectoryPath}/models/gguf`;
const WORKING_RESERVE_BYTES = 16 * 1024 * 1024;

export type LocalImportProgress = {
  importId: string;
  bytesRead: number;
  totalBytes: number;
  progress: number;
};

export type LocalImportResult = {
  model: ImportedModel;
  path: string;
  size: number;
};

export class LocalImportError extends Error {
  code: string;
  constructor(message: string, code = 'IMPORT_FAILED') {
    super(message);
    this.name = 'LocalImportError';
    this.code = code;
  }
}

function humanizeFilename(filename: string): string {
  return filename
    .replace(/\.gguf$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, char => char.toUpperCase()) || filename;
}

function sanitizeFilename(filename: string): string {
  const base = (filename || '').split(/[\\/]/).pop() || '';
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!cleaned.toLowerCase().endsWith('.gguf')) {
    throw new LocalImportError(i18n.t('models.local_import.invalid_file'), 'INVALID_GGUF');
  }
  return cleaned;
}

function decodeFileUri(uri: string): string {
  if (uri.startsWith('file://')) {
    try {
      return decodeURIComponent(uri.slice('file://'.length));
    } catch {
      return uri.slice('file://'.length);
    }
  }
  return uri;
}

function validateGgufHeader(buffer: Buffer) {
  if (buffer.length < 24) throw new LocalImportError(i18n.t('models.local_import.invalid_file'), 'INVALID_GGUF');
  if (buffer.toString('ascii', 0, 4) !== 'GGUF') {
    throw new LocalImportError(i18n.t('models.local_import.invalid_file'), 'INVALID_GGUF');
  }
  const version = buffer.readUInt32LE(4);
  if (version < 1 || version > 3) {
    throw new LocalImportError(i18n.t('models.local_import.invalid_file'), 'INVALID_GGUF');
  }
}

function newImportId(): string {
  return `import-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Ask the native SAF importer to stop; the temporary `.part` file is removed before it rejects. */
export async function cancelLocalGGUFImport(importId: string | null | undefined): Promise<void> {
  if (!importId || Platform.OS !== 'android' || !StorageModule?.cancelModelImport) return;
  try {
    await StorageModule.cancelModelImport(importId);
  } catch {
    // The import may already have finished.
  }
}

async function importWithNativeSaf({
  uri,
  filename,
  importId,
  declaredSize,
  onProgress,
}: {
  uri: string;
  filename: string;
  importId: string;
  declaredSize: number;
  onProgress?: (progress: LocalImportProgress) => void;
}): Promise<{ path: string; size: number }> {
  if (!StorageModule?.importModelFromUri) {
    throw new LocalImportError(i18n.t('models.local_import.unsupported'), 'UNSUPPORTED');
  }
  const token = importId.replace(/^import-/, '');
  const destinationDir = `${GGUF_ROOT}/local/${token}`;
  const emitter = new NativeEventEmitter(StorageModule);
  const subscription = emitter.addListener('onModelImportProgress', (event: LocalImportProgress) => {
    if (event?.importId !== importId) return;
    onProgress?.(event);
  });
  try {
    const result = await StorageModule.importModelFromUri(
      uri,
      destinationDir,
      filename,
      importId,
      declaredSize > 0 ? declaredSize : 0,
    );
    return { path: String(result?.path || `${destinationDir}/${filename}`), size: Number(result?.size || 0) };
  } catch (error: any) {
    const code = String(error?.code || 'IMPORT_FAILED');
    const message = code === 'IMPORT_CANCELLED'
      ? i18n.t('models.local_import.cancelled')
      : code === 'INSUFFICIENT_STORAGE'
        ? i18n.t('models.local_import.not_enough_space')
        : code === 'INVALID_GGUF' || code === 'INCOMPLETE_FILE'
          ? i18n.t('models.local_import.invalid_file')
          : i18n.t('models.local_import.failed');
    throw new LocalImportError(message, code);
  } finally {
    subscription.remove();
  }
}

async function importFromFilePath({
  uri,
  filename,
  importId,
  declaredSize,
  onProgress,
}: {
  uri: string;
  filename: string;
  importId: string;
  declaredSize: number;
  onProgress?: (progress: LocalImportProgress) => void;
}): Promise<{ path: string; size: number }> {
  const sourcePath = decodeFileUri(uri);
  const stat = await RNFS.stat(sourcePath);
  const size = Number(stat.size) || declaredSize;
  const free = await DeviceInfo.getFreeDiskStorage('important');
  if (size > 0 && size + WORKING_RESERVE_BYTES > free) {
    throw new LocalImportError(i18n.t('models.local_import.not_enough_space'), 'INSUFFICIENT_STORAGE');
  }
  const headerBase64 = await RNFS.read(sourcePath, 24, 0, 'base64');
  validateGgufHeader(Buffer.from(headerBase64, 'base64'));

  const token = importId.replace(/^import-/, '');
  const destinationDir = `${GGUF_ROOT}/local/${token}`;
  const finalPath = `${destinationDir}/${filename}`;
  const partPath = `${finalPath}.part`;
  await RNFS.mkdir(destinationDir);
  onProgress?.({ importId, bytesRead: 0, totalBytes: size, progress: 0 });
  try {
    await RNFS.copyFile(sourcePath, partPath);
    const copiedSize = Number((await RNFS.stat(partPath)).size) || size;
    if (size > 0 && copiedSize !== size) {
      throw new LocalImportError(i18n.t('models.local_import.invalid_file'), 'INCOMPLETE_FILE');
    }
    if (await RNFS.exists(finalPath)) await RNFS.unlink(finalPath);
    await RNFS.moveFile(partPath, finalPath);
    onProgress?.({ importId, bytesRead: copiedSize, totalBytes: copiedSize, progress: 100 });
    return { path: finalPath, size: copiedSize };
  } catch (error) {
    await RNFS.unlink(partPath).catch(() => {});
    await RNFS.unlink(finalPath).catch(() => {});
    if (error instanceof LocalImportError) throw error;
    throw new LocalImportError(i18n.t('models.local_import.failed'), 'IMPORT_FAILED');
  }
}

/**
 * Opens the system document picker, imports the selected GGUF into Prime's private model storage
 * and registers it. Returns null when the user backs out of the picker.
 *
 * On Android the selected `content://` URI is streamed by `StorageModule` so any SAF provider
 * (local storage, SD card, USB OTG, Downloads, cloud document providers) works without needing a
 * filesystem path. File URIs (iOS picker copies / "Open in") use the direct copy path.
 */
export async function pickAndImportLocalGGUF(options: {
  onProgress?: (progress: LocalImportProgress) => void;
  onImportId?: (importId: string) => void;
} = {}): Promise<LocalImportResult | null> {
  let picked: Awaited<ReturnType<typeof pick>>;
  try {
    picked = await pick({
      allowMultiSelection: false,
      type: Platform.OS === 'ios' ? ['public.data'] : ['*/*'],
    });
  } catch (error) {
    if (isErrorWithCode(error) && error.code === errorCodes.OPERATION_CANCELED) return null;
    throw new LocalImportError(i18n.t('models.local_import.failed'), 'PICK_FAILED');
  }
  if (!picked.length) return null;
  const file = picked[0];
  const originalName = file.name || decodeFileUri(file.uri).split('/').pop() || 'model.gguf';
  const filename = sanitizeFilename(originalName);
  const declaredSize = Number(file.size) || 0;

  const free = await DeviceInfo.getFreeDiskStorage('important');
  if (declaredSize > 0 && declaredSize + WORKING_RESERVE_BYTES > free) {
    throw new LocalImportError(i18n.t('models.local_import.not_enough_space'), 'INSUFFICIENT_STORAGE');
  }

  const importId = newImportId();
  options.onImportId?.(importId);
  const token = importId.replace(/^import-/, '');
  const modelId = `local/${token}/${filename}`;
  const useNativeSaf = Platform.OS === 'android' && !!StorageModule?.importModelFromUri;
  const result = useNativeSaf
    ? await importWithNativeSaf({
      uri: file.uri,
      filename,
      importId,
      declaredSize,
      onProgress: options.onProgress,
    })
    : await importFromFilePath({
      uri: file.uri,
      filename,
      importId,
      declaredSize,
      onProgress: options.onProgress,
    });

  const model: ImportedModel = {
    modelId,
    repoId: 'local',
    filename,
    quant: null,
    name: humanizeFilename(filename),
    description: i18n.t('models.local_model_description'),
    size: result.size,
    downloadUrl: '',
    author: i18n.t('models.local_provider'),
    source: 'local',
    sourceUri: file.uri,
    addedAt: new Date().toISOString(),
  };

  try {
    await ImportedModels.add(model);
  } catch (error) {
    await RNFS.unlink(result.path).catch(() => {});
    throw error;
  }
  return { model, path: result.path, size: result.size };
}
