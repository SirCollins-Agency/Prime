import { ImportedModel } from '@/utils/models/imported';
import i18n from '@/i18n';

/** FNV-1a hash used to give every direct URL a stable storage folder without extra dependencies. */
function stableToken(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

function humanize(filename: string): string {
  return filename
    .replace(/\.gguf$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, char => char.toUpperCase()) || filename;
}

/**
 * Validates a direct GGUF model URL and builds the registry entry for it. The entry is not persisted
 * until the caller has confirmed the download and added it to ImportedModels.
 */
export function buildRemoteGGUFModel(input: {
  url: string;
  name?: string;
  size?: number;
  author?: string;
  description?: string;
}): ImportedModel {
  let parsed: URL;
  try {
    parsed = new URL(input.url.trim());
  } catch {
    throw new Error('invalid_url');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('invalid_url');
  const filename = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || '');
  if (!/\.gguf$/i.test(filename)) throw new Error('invalid_file');
  const normalizedUrl = parsed.toString();
  const token = stableToken(`${normalizedUrl}\n${filename}`);
  return {
    modelId: `url/${token}/${filename}`,
    repoId: parsed.hostname,
    filename,
    quant: null,
    name: input.name?.trim() || humanize(filename),
    description: input.description?.trim() || i18n.t('models.url_model_description', { host: parsed.hostname }),
    size: Number.isFinite(Number(input.size)) ? Number(input.size) : 0,
    downloadUrl: normalizedUrl,
    author: input.author?.trim() || parsed.hostname,
    source: 'url',
    addedAt: new Date().toISOString(),
  };
}
