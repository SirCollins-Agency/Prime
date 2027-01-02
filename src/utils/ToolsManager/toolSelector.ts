/**
 * Fast, fully offline tool selector.
 *
 * Selection runs on every tool-using reply, so it must never load a model or touch the network.
 * The lexical scorer is deterministic, sub-millisecond for the tool sets Prime ships with, and is
 * used both as the primary selector and as the fallback when an optional local embedding/reranker
 * model is unavailable.
 *
 * Optional local embeddings are supported through `embed` (caller only passes it when the
 * embedding model is already downloaded) and cached per tool definition. Any failure falls back
 * to the lexical ranking.
 */

export type SelectableTool = {
  type?: string;
  function: {
    name: string;
    description?: string;
    parameters?: {
      type?: string;
      properties?: Record<string, { description?: string; [key: string]: unknown }>;
      required?: readonly string[];
    };
  };
};

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'for', 'of', 'to', 'in', 'on', 'at',
  'by', 'with', 'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its',
  'this', 'that', 'these', 'those', 'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'she',
  'they', 'them', 'their', 'can', 'could', 'would', 'should', 'will', 'shall', 'may', 'might',
  'do', 'does', 'did', 'have', 'has', 'had', 'please', 'just', 'about', 'into', 'over', 'up',
  'down', 'out', 'off', 'than', 'so', 'very', 'also', 'any', 'all', 'some', 'one', 'use', 'using',
]);

/** Splits text into lowercase terms, keeping unicode letters/numbers and dropping stop words. */
export function tokenizeForSelection(text: string): string[] {
  if (!text) return [];
  const words = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const tokens: string[] = [];
  for (const word of words) {
    if (word.length < 2 || STOP_WORDS.has(word)) continue;
    tokens.push(word);
    // Light English plural stripping so "events" matches "event" without a stemmer dependency.
    if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) tokens.push(word.slice(0, -1));
  }
  return tokens;
}

/** The searchable text of a tool definition. Stable across calls, used for caching. */
export function toolDocument(tool: SelectableTool): string {
  const fn = tool.function;
  const parts: string[] = [fn.name.replace(/[_-]+/g, ' ')];
  if (fn.description) parts.push(fn.description);
  if (fn.parameters?.properties) {
    for (const [key, schema] of Object.entries(fn.parameters.properties)) {
      parts.push(key.replace(/[_-]+/g, ' '));
      if (schema?.description) parts.push(String(schema.description));
    }
  }
  return parts.join(' ');
}

type LexicalDocument = {
  /** Term -> weight (name terms weigh more than description terms). */
  terms: Map<string, number>;
  /** Lowercased full document for phrase bonuses. */
  text: string;
};

/** Cache keyed by the exact definition text so repeated chat turns skip tokenization. */
const documents = new Map<string, LexicalDocument>();
const MAX_CACHED_DOCUMENTS = 256;

function buildLexicalDocument(tool: SelectableTool): LexicalDocument {
  const fn = tool.function;
  const key = JSON.stringify(tool);
  const cached = documents.get(key);
  if (cached) return cached;

  const terms = new Map<string, number>();
  const add = (text: string, weight: number) => {
    for (const token of tokenizeForSelection(text)) {
      const current = terms.get(token) ?? 0;
      if (weight > current) terms.set(token, weight);
    }
  };
  add(fn.name.replace(/[_-]+/g, ' '), 3);
  if (fn.description) add(fn.description, 1);
  if (fn.parameters?.properties) {
    for (const [propertyName, schema] of Object.entries(fn.parameters.properties)) {
      add(propertyName.replace(/[_-]+/g, ' '), 1.25);
      if (schema?.description) add(String(schema.description), 0.75);
    }
  }
  const document: LexicalDocument = { terms, text: toolDocument(tool).toLowerCase() };
  if (documents.size >= MAX_CACHED_DOCUMENTS) {
    const first = documents.keys().next().value;
    if (first !== undefined) documents.delete(first);
  }
  documents.set(key, document);
  return document;
}

export function clearToolSelectionCache() {
  documents.clear();
}

/** Deterministic lexical relevance score for one tool against a prompt. */
export function scoreToolLexically(tool: SelectableTool, promptTokens: string[], promptText: string): number {
  const document = buildLexicalDocument(tool);
  if (!promptTokens.length) return 0;
  let score = 0;
  const seen = new Set<string>();
  for (const token of promptTokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    const weight = document.terms.get(token);
    if (weight) score += weight;
    // Partial prefix matches help for "calendar" vs "calendaring" / plural forms.
    else if (token.length >= 4) {
      for (const [term, termWeight] of document.terms) {
        if (term.length >= 4 && (term.startsWith(token) || token.startsWith(term))) {
          score += termWeight * 0.5;
          break;
        }
      }
    }
  }
  const normalizedPrompt = promptText.toLowerCase().trim();
  if (normalizedPrompt.length >= 3 && document.text.includes(normalizedPrompt)) score += 4;
  return score;
}

function cosine(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (!normA || !normB) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

const documentVectors = new Map<string, number[]>();

/**
 * Optional embedding scorer: embeds the prompt and (cached) tool documents via the supplied
 * callback. Returns null on any error so callers use the lexical ranking instead.
 */
export async function scoreToolsWithEmbeddings(
  tools: SelectableTool[],
  prompt: string,
  embed: (texts: string[]) => Promise<number[][] | null>,
): Promise<number[] | null> {
  try {
    if (!tools.length || !prompt.trim()) return null;
    const uncached = tools.filter((tool) => !documentVectors.has(toolDocument(tool)));
    const texts = [prompt, ...uncached.map(toolDocument)];
    const vectors = await embed(texts);
    if (!vectors || vectors.length !== texts.length) return null;
    const queryVector = vectors[0];
    if (!Array.isArray(queryVector) || !queryVector.length) return null;

    let offset = 1;
    for (const tool of uncached) {
      const key = toolDocument(tool);
      documentVectors.set(key, vectors[offset++]);
      if (documentVectors.size > MAX_CACHED_DOCUMENTS) {
        const first = documentVectors.keys().next().value;
        if (first !== undefined) documentVectors.delete(first);
      }
    }
    return tools.map((tool) => cosine(queryVector, documentVectors.get(toolDocument(tool)) ?? []));
  } catch {
    return null;
  }
}

export type SelectToolsOptions = {
  topN: number;
  /** Optional local embedder. Only pass this when its model is already on disk. */
  embed?: (texts: string[]) => Promise<number[][] | null>;
  /** Optional pre-computed embedding scores aligned with `tools` (tests / custom callers). */
  embeddingScores?: number[] | null;
};

/**
 * Selects the `topN` most relevant tools using a deterministic lexical score blended with optional
 * local embedding similarity. Ties keep the original catalog order, so output is always stable.
 * Returns all tools (in original order) when they already fit.
 */
export async function selectTools<T extends SelectableTool>(
  tools: T[],
  prompt: string,
  options: SelectToolsOptions,
): Promise<T[]> {
  const topN = Math.max(1, Math.floor(options.topN));
  if (tools.length <= topN) return tools;

  const promptText = String(prompt ?? '');
  const promptTokens = tokenizeForSelection(promptText);
  let embeddingScores = options.embeddingScores ?? null;
  if (!embeddingScores && options.embed) {
    embeddingScores = await scoreToolsWithEmbeddings(tools, promptText, options.embed);
  }

  const scored = tools.map((tool, index) => {
    const lexical = scoreToolLexically(tool, promptTokens, promptText);
    const embedding = embeddingScores?.[index] ?? 0;
    return {
      tool,
      index,
      score: lexical + (Number.isFinite(embedding) ? Math.max(0, embedding) * 3 : 0),
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.index - b.index;
  });
  return scored.slice(0, topN).map((entry) => entry.tool);
}
