import type { CatalogTool, ToolSearchMatch } from '../types.js';
import type { MemoryLiteDB } from '../storage/database.js';
import { cosineSimilarity, type EmbeddingProvider } from '../memory/embedder.js';
import { buildSafeFtsQuery, extractSearchTerms } from '../utils/tokenizer.js';
import { isToolReadOnly } from './policy.js';

const RRF_K = 45;

export class ToolSearchEngine {
  constructor(
    private readonly db: MemoryLiteDB,
    private readonly embedder: EmbeddingProvider
  ) {}

  async search(params: {
    query?: string;
    server?: string;
    limit?: number;
  }): Promise<ToolSearchMatch[]> {
    const limit = Math.min(Math.max(params.limit ?? 8, 1), 30);
    const allTools = this.db.listCatalogTools(params.server);
    if (allTools.length === 0) return [];

    const query = params.query?.trim() ?? '';
    if (!query) {
      return allTools.slice(0, limit).map((tool) => this.toMatch(tool, 1 + Math.log1p(tool.invokeCount) * 0.2));
    }

    const toolMap = new Map<string, CatalogTool>(allTools.map((t) => [t.qualifiedName, t]));

    // Signal 1: FTS5 BM25 on code & CJK tokenized tool metadata
    const ftsQuery = buildSafeFtsQuery(query);
    const ftsHits = ftsQuery ? this.db.searchToolCatalogFts(ftsQuery, 40) : [];
    const ftsRank = new Map<string, number>();
    ftsHits
      .filter((h) => toolMap.has(h.qualifiedName))
      .forEach((h, idx) => ftsRank.set(h.qualifiedName, idx + 1));

    // Signal 2: Vector cosine similarity
    const queryVec = await this.embedder.embed(query);
    const toolVecs = this.db.getToolVectors(this.embedder.id).filter((v) => toolMap.has(v.qualifiedName));
    const vecRanked = toolVecs
      .map((v) => ({
        qualifiedName: v.qualifiedName,
        sim: cosineSimilarity(queryVec, v.vector),
      }))
      .filter((v) => v.sim >= 0.16)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, 40);
    const vecRank = new Map<string, number>();
    const vecSim = new Map<string, number>();
    vecRanked.forEach((v, idx) => {
      vecRank.set(v.qualifiedName, idx + 1);
      vecSim.set(v.qualifiedName, v.sim);
    });

    // Signal 3: Direct substring / identifier boost & usage affinity
    const terms = extractSearchTerms(query);
    const queryLower = query.toLowerCase();

    const scored: Array<{ tool: CatalogTool; score: number }> = [];
    for (const tool of allTools) {
      const rFts = ftsRank.get(tool.qualifiedName);
      const rVec = vecRank.get(tool.qualifiedName);

      const ftsScore = rFts ? 1.9 / (RRF_K + rFts) : 0;
      const simVal = vecSim.get(tool.qualifiedName) ?? 0;
      const vecScore = rVec ? (1.25 / (RRF_K + rVec)) * Math.min(1, simVal / 0.35) : 0;

      let lexicalBoost = 0;
      const nameLower = `${tool.serverId} ${tool.toolName}`.toLowerCase();
      const descLower = tool.description.toLowerCase();

      if (tool.toolName.toLowerCase() === queryLower || tool.qualifiedName.toLowerCase() === queryLower) {
        lexicalBoost += 0.12;
      } else if (nameLower.includes(queryLower)) {
        lexicalBoost += 0.05;
      }

      for (const term of terms) {
        if (nameLower.includes(term)) lexicalBoost += 0.018;
        else if (descLower.includes(term)) lexicalBoost += 0.006;
      }

      const raw = ftsScore + vecScore + lexicalBoost;
      if (raw <= 0) continue;

      const usageAffinity = 1 + Math.min(0.25, Math.log1p(tool.invokeCount) * 0.08);
      scored.push({
        tool,
        score: Number((raw * usageAffinity * 100).toFixed(4)),
      });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => this.toMatch(s.tool, s.score));
  }

  private toMatch(tool: CatalogTool, score: number): ToolSearchMatch {
    return {
      qualifiedName: tool.qualifiedName,
      serverId: tool.serverId,
      toolName: tool.toolName,
      description:
        tool.description.length > 140
          ? `${tool.description.slice(0, 137)}...`
          : tool.description,
      score,
      rawTokens: tool.rawTokens,
      readOnly: isToolReadOnly(tool),
      tags: tool.tags,
    };
  }
}
