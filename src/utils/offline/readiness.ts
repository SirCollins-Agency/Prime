import * as RNFS from '@dr.pogodin/react-native-fs';
import { defaultModels } from '@/utils/models';
import ImportedModels from '@/utils/models/imported';
import { EMBEDDING_MODEL, RERANKER_MODEL, resolveDestinationPathFromGGUFUrl, resolveModelStoragePath } from '@/utils/models/defaults';
import OnDeviceEmbedderProvider from '@/utils/Embedder/onDevice';
import ToolReranker from '@/utils/ToolsManager/toolReranker';
import { TEMPLATE_PACK_VERSION } from '@/utils/chat/templatePack';

export type OfflineComponentId = 'chat' | 'embedding' | 'reranker' | 'templates';

export type OfflineComponentStatus = {
  id: OfflineComponentId;
  /** Installed/bundled and ready to use without a network connection. */
  ready: boolean;
  /** Bundled components are always ready and cannot be removed. */
  bundled: boolean;
  /** Optional packs can be downloaded or removed from this screen. */
  optional: boolean;
  /** Approximate download size shown on the download button. */
  size?: string;
  /** Absolute path when the component is a file on disk. */
  path?: string | null;
};

export type OfflineReadiness = {
  components: OfflineComponentStatus[];
  /** True when a chat model, the bundled template pack and local runtime are ready offline. */
  coreReady: boolean;
  /** True when every optional pack is present too. */
  fullyReady: boolean;
};

async function fileExists(path: string | null | undefined): Promise<boolean> {
  if (!path) return false;
  try {
    return await RNFS.exists(path);
  } catch {
    return false;
  }
}

/** Resolves the on-disk path for the currently selected on-device model, if any. */
export async function chatModelPath(modelId: string | null | undefined): Promise<string | null> {
  if (!modelId) return null;
  const catalog = defaultModels.find((model) => model.id === modelId);
  if (catalog) return resolveModelStoragePath(catalog) || null;
  const imported = await ImportedModels.find(modelId).catch(() => null);
  if (imported) return resolveModelStoragePath(imported) || null;
  // Unknown/imported id ending in .gguf lives directly under models/gguf.
  if (/\.gguf$/i.test(modelId)) return resolveModelStoragePath({ modelId });
  return null;
}

/**
 * Checks which on-device components are present. Filesystem-only and never touches the network.
 * `modelId` is the currently selected on-device model (null when a cloud provider is selected).
 */
export async function getOfflineReadiness(modelId: string | null | undefined): Promise<OfflineReadiness> {
  const chatPath = await chatModelPath(modelId);
  const [chatReady, embeddingReady, rerankerReady] = await Promise.all([
    fileExists(chatPath),
    OnDeviceEmbedderProvider.isModelDownloaded(),
    new ToolReranker().isModelReady(),
  ]);

  const embeddingPath = resolveDestinationPathFromGGUFUrl(EMBEDDING_MODEL.tag);
  const rerankerPath = resolveDestinationPathFromGGUFUrl(RERANKER_MODEL.tag);

  const components: OfflineComponentStatus[] = [
    {
      id: 'chat',
      ready: chatReady,
      bundled: false,
      optional: false,
      size: defaultModels.find((model) => model.id === modelId)?.size
        ? `${(defaultModels.find((model) => model.id === modelId)!.size / 1e9).toFixed(1)} GB`
        : undefined,
      path: chatPath,
    },
    {
      id: 'templates',
      ready: true,
      bundled: true,
      optional: false,
      size: `v${TEMPLATE_PACK_VERSION}`,
    },
    {
      id: 'embedding',
      ready: embeddingReady,
      bundled: false,
      optional: true,
      size: EMBEDDING_MODEL.size,
      path: embeddingPath,
    },
    {
      id: 'reranker',
      ready: rerankerReady,
      bundled: false,
      optional: true,
      size: RERANKER_MODEL.size,
      path: rerankerPath,
    },
  ];

  const coreReady = components.find((component) => component.id === 'chat')!.ready
    && components.find((component) => component.id === 'templates')!.ready;
  const fullyReady = coreReady && embeddingReady && rerankerReady;
  return { components, coreReady, fullyReady };
}
