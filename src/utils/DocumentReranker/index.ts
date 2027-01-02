import type { SemanticSearchResult } from "@/utils/VectorDB";
import rerankerContext from "@/utils/models/rerankerContext";

/**
 * Optional document chunk reranker using the shared on-device cross-encoder model.
 *
 * Flow: wider vector search → cross-encoder rerank → topK results.
 * Never downloads a model: when the optional reranker is not on disk, or ranking fails, results
 * keep their vector-search order. The native context is shared with tool reranking and reused
 * across calls (unloaded when idle) instead of loaded/released on every prompt.
 */
export default class DocumentReranker {
  static instance: DocumentReranker;

  constructor() {
    if (DocumentReranker.instance) return DocumentReranker.instance;
    DocumentReranker.instance = this;
  }

  private log(text: string, ...args: any[]) {
    console.log(`\x1b[35m[DocumentReranker]\x1b[0m ${text}`, ...args);
  }

  async isModelReady(): Promise<boolean> {
    return rerankerContext.isModelReady();
  }

  /**
   * Calculate how many results to fetch from vector search before reranking.
   * Mirrors the core app: 10% of total embeddings, clamped to [10, 50].
   */
  static searchLimit(totalEmbeddings: number): number {
    return Math.max(10, Math.min(50, Math.ceil(totalEmbeddings * 0.1)));
  }

  /**
   * Rerank semantic search results against the user's query using the cross-encoder.
   * Returns topK results sorted by rerank score, preserving original scores for threshold filtering.
   */
  async rerank(
    query: string,
    results: SemanticSearchResult[],
    topK: number,
  ): Promise<(SemanticSearchResult & { rerankScore: number })[]> {
    if (results.length === 0) return [];
    const fallback = () => results.slice(0, topK).map(r => ({ ...r, rerankScore: 1 - r.score }));
    if (results.length <= topK) {
      return results.map(r => ({ ...r, rerankScore: 1 - r.score }));
    }

    try {
      if (!(await this.isModelReady())) {
        this.log('Model not available, skipping rerank');
        return fallback();
      }

      this.log(`Reranking ${results.length} chunks against query: "${query.slice(0, 80)}..."`);
      const startTime = Date.now();
      const documents = results.map(r => String(r.metadata.content ?? '').slice(0, 512));
      const reranked = await rerankerContext.rerank(query, documents);
      if (!reranked) return fallback();

      const scored = reranked.map(entry => ({
        ...results[entry.index],
        rerankScore: entry.score,
      }));
      scored.sort((a, b) => b.rerankScore - a.rerankScore);
      const selected = scored.slice(0, topK);

      this.log(`Reranked ${results.length} → ${selected.length} chunks in ${Date.now() - startTime}ms`);
      return selected;
    } catch (error) {
      this.log('Reranking failed, falling back to vector search order', error);
      return fallback();
    }
  }
}
