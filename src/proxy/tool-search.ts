import type { CatalogTool, ToolSearchMatch } from '../types.js';
import type { MemoryLiteDB } from '../storage/database.js';
import { cosineSimilarity, embedText, type EmbeddingProvider } from '../memory/embedder.js';
import { buildSafeFtsQuery, extractSearchTerms } from '../utils/tokenizer.js';
import { isToolReadOnly } from './policy.js';

const RRF_K = 45;

/**
 * Lightweight zero-dependency CJK-to-English developer intent bridge so Chinese queries
 * effortlessly discover English upstream MCP tools (e.g., "拉取请求" -> "pull request").
 */
const CJK_TOOL_SYNONYMS: Array<[RegExp, string]> = [
  [/拉取请求|合并请求|提\s*pr|创建\s*pr/i, 'pull request create merge github'],
  [/工作流|流水线|构建状态|ci/i, 'workflow runs actions ci build'],
  [/代码搜索|搜代码|查符号/i, 'search code symbols'],
  [/慢查询|执行计划|缺索引|查索引/i, 'explain query plan slow index sql'],
  [/表结构|字段|外键|建表/i, 'table schema columns foreign keys describe postgres'],
  [/数据库迁移|迁移脚本|变更表/i, 'ddl migration schema apply sql'],
  [/查数据库|执行\s*sql|查询表/i, 'execute sql query select postgres'],
  [/容器日志|pod\s*日志|崩溃日志|报错日志|查看日志/i, 'pod logs kubernetes crash oomkilled'],
  [/重启|滚动更新|重新部署/i, 'rollout restart deployment kubernetes'],
  [/扩容|缩容|副本数/i, 'scale replicas replicaset deployment kubernetes'],
  [/发消息|通知|告警|频道/i, 'post channel message alert notification slack'],
  [/历史消息|复盘|讨论记录/i, 'search messages history postmortem slack'],
  [/读文件|读取行|查看源码/i, 'read file range local workspace'],
  [/找文件|查找文件|匹配文件|通配符/i, 'search files glob find pattern'],
];

function expandBilingualToolQuery(query: string): string {
  const extras: string[] = [];
  for (const [pattern, expansion] of CJK_TOOL_SYNONYMS) {
    if (pattern.test(query)) {
      extras.push(expansion);
    }
  }
  return extras.length > 0 ? `${query} ${extras.join(' ')}` : query;
}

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
    const requestedLimit = params.limit ?? 8;
    const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 30) : 8;
    const allTools = this.db.listCatalogTools(params.server);
    if (allTools.length === 0) return [];

    const query = params.query?.trim() ?? '';
    if (!query) {
      return allTools.slice(0, limit).map((tool) => this.toMatch(tool, 1 + Math.log1p(tool.invokeCount) * 0.2));
    }

    const effectiveQuery = expandBilingualToolQuery(query);
    const toolMap = new Map<string, CatalogTool>(allTools.map((t) => [t.qualifiedName, t]));

    // Signal 1: FTS5 BM25 on code & CJK tokenized tool metadata (server filter pushed into SQL)
    const ftsQuery = buildSafeFtsQuery(effectiveQuery);
    const ftsHits = ftsQuery ? this.db.searchToolCatalogFts(ftsQuery, 40, params.server) : [];
    const ftsRank = new Map<string, number>();
    ftsHits
      .filter((h) => toolMap.has(h.qualifiedName))
      .forEach((h, idx) => ftsRank.set(h.qualifiedName, idx + 1));

    // Signal 2: Vector cosine similarity
    const { providerId, vector: queryVec } = await embedText(this.embedder, effectiveQuery);
    const toolVecs = this.db.getToolVectors(providerId).filter((v) => toolMap.has(v.qualifiedName));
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
    const terms = extractSearchTerms(effectiveQuery);
    const queryLower = effectiveQuery.toLowerCase();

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
