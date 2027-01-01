import uiStore from '@/store/UIStore';
import { HfGGUFQuant, HfGGUFRepoSummary } from '@/utils/api/hfGguf';
import i18n from '@/i18n';

/**
 * Models the user added to Prime: Hugging Face quants, direct URLs and local GGUF files.
 *
 * Hugging Face model ids are `org/repo/file.gguf` so several quants of the same repo can live
 * side by side. Local files use `local/<token>/<filename>.gguf`. In both cases the id is the
 * relative path under `models/gguf/`, so `LlamaRnWrapper.determineGgufFilePath` resolves ids that
 * end in `.gguf` straight to their on-disk file without a separate lookup.
 */
export type ModelSource = 'huggingface' | 'url' | 'local';

export type ImportedModel = {
  /** `org/repo/file.gguf` for remote models, `local/<token>/<filename>.gguf` for local files */
  modelId: string;
  /** `org/repo` for Hugging Face; `local` or the URL host for other sources */
  repoId: string;
  filename: string;
  quant: string | null;
  name: string;
  description: string;
  /** File size in bytes */
  size: number;
  downloadUrl: string;
  /** Hugging Face author/org, shown as the provider group */
  author: string;
  architecture?: string;
  params?: number;
  contextLength?: number;
  /** Where the model came from. Older records without this field are Hugging Face imports. */
  source?: ModelSource;
  /** Original SAF/content URI for local imports (for diagnostics only; the file lives in app storage). */
  sourceUri?: string;
  /** ISO date the user added it */
  addedAt: string;
};

export const PRIME_MODELS_STORAGE_KEY = 'prime_models_v1' as const;
/** Legacy storage key read once during migration so existing installed models survive the rebrand. */
export const IMPORTED_MODELS_STORAGE_KEY = 'hf_imported_models' as const;
const MIGRATION_MARKER_KEY = 'prime_models_migrated_v1' as const;

export function importedModelId(repoId: string, filename: string) {
  return `${repoId}/${filename}`;
}

/**
 * List description for an imported model, in the current UI language. Built when the list is shown
 * (see OnDeviceProvider.availableModels) so it follows language changes after the model was added.
 */
export function describeImportedModel(model: { source?: ModelSource; repoId: string; architecture?: string; contextLength?: number }): string {
  if (model.source === 'local') return i18n.t('models.local_model_description');
  if (model.source === 'url') return i18n.t('models.url_model_description', { host: model.repoId });
  const specs = [
    model.architecture,
    model.contextLength ? i18n.t('hf_import.context', { value: Math.round(model.contextLength / 1024) }) : null,
  ].filter(Boolean).join(' · ');
  return specs
    ? i18n.t('models.imported_description_specs', { repo: model.repoId, specs })
    : i18n.t('models.imported_description', { repo: model.repoId });
}

export function buildImportedModel(repo: HfGGUFRepoSummary, quant: HfGGUFQuant): ImportedModel {
  const quantLabel = quant.quant ? ` (${quant.quant})` : '';

  return {
    modelId: importedModelId(repo.id, quant.filename),
    repoId: repo.id,
    filename: quant.filename,
    quant: quant.quant,
    name: `${repo.title}${quantLabel}`,
    description: describeImportedModel({ repoId: repo.id, architecture: repo.architecture, contextLength: repo.contextLength }),
    size: quant.size,
    downloadUrl: quant.downloadUrl,
    author: repo.author,
    architecture: repo.architecture,
    params: repo.params,
    contextLength: repo.contextLength,
    addedAt: new Date().toISOString(),
  };
}

function normalizeModels(raw: unknown): ImportedModel[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is ImportedModel => !!item && typeof item === 'object' && typeof (item as any).modelId === 'string')
    .map(item => ({ ...item, source: item.source ?? 'huggingface' }));
}

async function writeModels(models: ImportedModel[]): Promise<ImportedModel[]> {
  await uiStore.setToStorage(PRIME_MODELS_STORAGE_KEY, models);
  return models;
}

const ImportedModels = {
  async list(): Promise<ImportedModel[]> {
    const current = await uiStore.getFromStorage<ImportedModel[] | null>(PRIME_MODELS_STORAGE_KEY, null);
    if (Array.isArray(current)) return normalizeModels(current);

    // One-time migration: preserve models added before the Prime registry existed.
    const migrated = await uiStore.getFromStorage<unknown>(MIGRATION_MARKER_KEY, false);
    if (!migrated) {
      const legacy = normalizeModels(await uiStore.getFromStorage<unknown>(IMPORTED_MODELS_STORAGE_KEY, []));
      // A crash between writing the new key and the marker re-reads the legacy key; the write is idempotent.
      if (legacy.length) await writeModels(legacy);
      await uiStore.setToStorage(MIGRATION_MARKER_KEY, true);
      return legacy;
    }
    return [];
  },

  async has(modelId: string): Promise<boolean> {
    const models = await ImportedModels.list();
    return models.some(m => m.modelId === modelId);
  },

  async find(modelId: string): Promise<ImportedModel | null> {
    const models = await ImportedModels.list();
    return models.find(m => m.modelId === modelId) ?? null;
  },

  /** Adds (or replaces) an imported model definition. */
  async add(model: ImportedModel): Promise<ImportedModel[]> {
    const models = (await ImportedModels.list()).filter(m => m.modelId !== model.modelId);
    models.push({ ...model, source: model.source ?? 'huggingface' });
    return writeModels(models);
  },

  async remove(modelId: string): Promise<ImportedModel[]> {
    const models = (await ImportedModels.list()).filter(m => m.modelId !== modelId);
    // Keep the legacy key in sync in case an older build is restored over this install.
    const legacy = await uiStore.getFromStorage<ImportedModel[]>(IMPORTED_MODELS_STORAGE_KEY, []);
    if (Array.isArray(legacy) && legacy.some(m => m.modelId === modelId)) {
      await uiStore.setToStorage(IMPORTED_MODELS_STORAGE_KEY, legacy.filter(m => m.modelId !== modelId));
    }
    return writeModels(models);
  },
};

export default ImportedModels;
