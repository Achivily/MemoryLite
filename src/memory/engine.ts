import { randomUUID } from 'node:crypto';
import type {
  MemoryEngineConfig,
  MemoryIndexCard,
  MemoryKind,
  MemoryRecord,
  MemoryScope,
  ProjectContext,
  RecallOptions,
  RecallResult,
  RememberInput,
  RememberResult,
  SessionBrief,
} from '../types.js';
import type { MemoryLiteDB, SearchFilterOptions } from '../storage/database.js';
import {
  buildSafeFtsQuery,
  estimateTokens,
  extractSearchTerms,
  sliceToTokenBudget,
} from '../utils/tokenizer.js';
import { redactSecrets, redactUnknown } from '../utils/redactor.js';
import {
  assertValidMemoryKind,
  assertValidMemoryScope,
  deriveSummary,
  deriveTitle,
  extractEntitiesFromText,
  jaccardSimilarity,
  normalizeTextForHash,
  parseTimeExpression,
  sha256,
} from '../utils/text.js';
import { cosineSimilarity, embedText, type EmbeddingProvider } from './embedder.js';
import { KnowledgeGraphEngine } from './graph.js';

const KIND_HALF_LIFE_DAYS: Record<MemoryKind, number> = {
  preference: 365,
  decision: 180,
  gotcha: 150,
  procedure: 120,
  fact: 90,
  task: 21,
  checkpoint: 14,
  episode: 21,
  observation: 14,
  artifact: 7,
};

const KIND_DEFAULT_IMPORTANCE: Record<MemoryKind, number> = {
  decision: 0.9,
  gotcha: 0.92,
  preference: 0.88,
  procedure: 0.82,
  checkpoint: 0.8,
  task: 0.78,
  fact: 0.72,
  episode: 0.6,
  observation: 0.55,
  artifact: 0.45,
};

const RRF_K = 60;

export class MemoryEngine {
  readonly graph: KnowledgeGraphEngine;

  constructor(
    private readonly db: MemoryLiteDB,
    private readonly embedder: EmbeddingProvider,
    private readonly config: MemoryEngineConfig,
    private readonly defaultProject: ProjectContext
  ) {
    this.graph = new KnowledgeGraphEngine(db);
  }

  /**
   * Store or merge a memory with runtime validation, secret redaction across all fields,
   * scope/branch-aware deduplication, atomic SQLite persistence, and bi-temporal supersession.
   */
  async remember(input: RememberInput): Promise<RememberResult> {
    const now = Date.now();
    const kind: MemoryKind = assertValidMemoryKind(input.kind, 'fact');
    const scope: MemoryScope = assertValidMemoryScope(input.scope, this.config.defaultScope);
    const projectId =
      scope === 'global' ? 'global' : (input.projectId ?? this.defaultProject.projectId);
    const branch = input.branch ?? this.defaultProject.branch;

    let cleanContent = input.content.trim();
    let cleanTitle = input.title?.trim() ?? '';
    let cleanSummary = input.summary?.trim() ?? '';
    let cleanTags = (input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
    let cleanExplicitEntities = (input.entities ?? []).map((e) => e.trim()).filter(Boolean);
    let cleanMetadata = input.metadata;
    let cleanSourceTool = input.sourceTool ? input.sourceTool.trim() : undefined;
    let redactedCount = 0;

    if (this.config.redactSecrets) {
      const contentRed = redactSecrets(cleanContent);
      cleanContent = contentRed.text;
      redactedCount += contentRed.redactedCount;

      if (cleanTitle) {
        const titleRed = redactSecrets(cleanTitle);
        cleanTitle = titleRed.text;
        redactedCount += titleRed.redactedCount;
      }
      if (cleanSummary) {
        const sumRed = redactSecrets(cleanSummary);
        cleanSummary = sumRed.text;
        redactedCount += sumRed.redactedCount;
      }
      if (cleanSourceTool) {
        // Redact FULL sourceTool BEFORE truncating so secrets beyond char 96 cannot survive
        const toolRed = redactSecrets(cleanSourceTool);
        cleanSourceTool = toolRed.text;
        redactedCount += toolRed.redactedCount;
      }
      cleanTags = cleanTags.map((t) => {
        const r = redactSecrets(t);
        redactedCount += r.redactedCount;
        return r.text;
      });
      cleanExplicitEntities = cleanExplicitEntities.map((e) => {
        const r = redactSecrets(e);
        redactedCount += r.redactedCount;
        return r.text;
      });
      if (cleanMetadata) {
        cleanMetadata = redactUnknown(cleanMetadata) as Record<string, unknown>;
      }
    }

    if (cleanSourceTool) {
      cleanSourceTool = cleanSourceTool
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/[^a-zA-Z0-9_.:/-]/g, '_')
        .slice(0, 96);
    }

    const title = cleanTitle || deriveTitle(cleanContent);
    const summary = cleanSummary || deriveSummary(cleanContent);
    const contentHash = sha256(normalizeTextForHash(`${kind}:${title}:${cleanContent}`));
    const tags = Array.from(new Set(cleanTags));

    // 1. Exact content deduplication (respecting scope, branch, supersession, and expiry)
    if (!input.skipDedup) {
      const exact = this.db.findByContentHash(projectId, scope, branch, contentHash, now);
      if (exact) {
        this.db.touchMemories([exact.id], now);
        return {
          memory: { ...exact, accessCount: exact.accessCount + 1, lastAccessedAt: now },
          action: 'deduplicated',
          redactedCount,
          entitiesExtracted: exact.entities,
          edgesCreated: 0,
        };
      }

      // 2. Near-duplicate merge within same project/scope/branch/kind
      const recentSameKind = this.db.listMemories({
        projectId,
        scope,
        branch,
        kinds: [kind],
        now,
        limit: 20,
      });
      for (const candidate of recentSameKind) {
        if (candidate.scope !== scope) continue;
        if (scope === 'branch' && candidate.branch !== branch) continue;
        const sim = jaccardSimilarity(
          `${title} ${cleanContent.slice(0, 600)}`,
          `${candidate.title} ${candidate.content.slice(0, 600)}`
        );
        if (sim >= this.config.dedupThreshold) {
          const mergedTags = Array.from(new Set([...candidate.tags, ...tags]));
          const updatedTitle = title.length > candidate.title.length ? title : candidate.title;
          const updatedContent =
            cleanContent.length > candidate.content.length ? cleanContent : candidate.content;
          const updatedSummary = deriveSummary(updatedContent);
          const mergedExtracted = extractEntitiesFromText(
            `${updatedTitle}\n${updatedContent}`,
            [...candidate.entities, ...cleanExplicitEntities],
            cleanSourceTool ?? candidate.sourceTool
          );
          const updated: MemoryRecord = {
            ...candidate,
            title: updatedTitle,
            content: updatedContent,
            summary: updatedSummary,
            tags: mergedTags,
            entities: mergedExtracted.map((e) => e.name),
            contentHash: sha256(normalizeTextForHash(`${kind}:${updatedTitle}:${updatedContent}`)),
            importance: Math.max(
              candidate.importance,
              clampImportance(input.importance, KIND_DEFAULT_IMPORTANCE[kind])
            ),
            tokenCount: estimateTokens(updatedContent),
            updatedAt: now,
            lastAccessedAt: now,
          };

          const embedded = await embedText(
            this.embedder,
            `${updated.title}\n${updated.summary}\n${updated.tags.join(' ')}\n${updated.entities.join(' ')}`
          );

          let edgesCreated = 0;
          this.db.transaction(() => {
            this.db.updateMemory(updated);
            this.db.upsertMemoryVector(updated.id, embedded.providerId, embedded.vector, now);
            edgesCreated = this.graph.indexMemoryEntities(
              updated.id,
              projectId,
              mergedExtracted,
              updated.kind,
              now
            ).edgesCreated;
          });

          return {
            memory: updated,
            action: 'merged',
            redactedCount,
            entitiesExtracted: updated.entities,
            edgesCreated,
          };
        }
      }
    }

    const extracted = extractEntitiesFromText(
      `${title}\n${cleanContent}`,
      cleanExplicitEntities,
      cleanSourceTool
    );
    const entityNames = extracted.map((e) => e.name);
    // validUntil defaults unsigned relative durations like "14d" into the FUTURE
    const validUntil = parseTimeExpression(input.validUntil, now, 'future');

    const record: MemoryRecord = {
      id: `mem_${randomUUID().slice(0, 12)}`,
      kind,
      scope,
      projectId,
      branch,
      title,
      content: cleanContent,
      summary,
      tags,
      entities: entityNames,
      source: input.source ?? 'agent',
      sourceTool: cleanSourceTool,
      contentHash,
      tokenCount: estimateTokens(cleanContent),
      importance: clampImportance(input.importance, KIND_DEFAULT_IMPORTANCE[kind]),
      accessCount: 0,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
      validUntil,
      supersededBy: null,
      deletedAt: null,
      metadata: cleanMetadata,
    };

    // Compute embedding BEFORE opening SQLite write transaction so DB locks stay sub-millisecond
    const embedInput = `${record.title}\n${record.summary}\n${record.tags.join(' ')}\n${record.entities.join(' ')}\n${record.content.slice(0, 1500)}`;
    const embedded = await embedText(this.embedder, embedInput);

    let edgesCreated = 0;
    this.db.transaction(() => {
      this.db.insertMemory(record);
      if (input.supersedes) {
        this.db.markSuperseded(input.supersedes, record.id, now);
      }
      this.db.upsertMemoryVector(record.id, embedded.providerId, embedded.vector, now);
      const graphRes = this.graph.indexMemoryEntities(
        record.id,
        projectId,
        extracted,
        record.kind,
        now
      );
      edgesCreated = graphRes.edgesCreated;
    });

    return {
      memory: record,
      action: 'created',
      redactedCount,
      entitiesExtracted: entityNames,
      edgesCreated,
    };
  }

  /**
   * 3-Layer Progressive Disclosure Recall backed by Quad-Hybrid RRF + Cognitive Dynamics.
   */
  async recall(options: RecallOptions = {}): Promise<RecallResult> {
    const now = Date.now();
    const mode =
      options.mode ?? (options.ids?.length ? 'full' : options.aroundId ? 'timeline' : 'index');
    const projectId = options.projectId ?? this.defaultProject.projectId;
    const branch = options.branch ?? this.defaultProject.branch;
    const rawMaxTokens =
      typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens)
        ? options.maxTokens
        : this.config.defaultRecallMaxTokens;
    const maxTokens = Math.max(120, Math.min(rawMaxTokens, 32000));
    const rawLimit =
      typeof options.limit === 'number' && Number.isFinite(options.limit)
        ? options.limit
        : mode === 'index'
          ? 8
          : 5;
    const limit = Math.min(Math.max(Math.trunc(rawLimit), 1), 30);

    // Layer 2: Exact ID fetch (enforcing project/branch isolation)
    if (mode === 'full' && options.ids && options.ids.length > 0) {
      const records = this.db
        .getMemoriesByIds(options.ids)
        .filter(
          (r) =>
            r.scope === 'global' ||
            (r.projectId === projectId && (r.scope !== 'branch' || r.branch === branch))
        );
      this.db.touchMemories(
        records.map((r) => r.id),
        now
      );
      return this.packFullRecords(records, maxTokens, options.excerptQuery, projectId);
    }

    // Layer 1: Timeline context around a specific memory ID (enforcing project isolation)
    if (mode === 'timeline' && options.aroundId) {
      const pivot = this.db.getMemoryById(options.aroundId);
      if (
        !pivot ||
        (pivot.scope !== 'global' &&
          (pivot.projectId !== projectId || (pivot.scope === 'branch' && pivot.branch !== branch)))
      ) {
        return {
          mode: 'timeline',
          totalFound: 0,
          returnedCount: 0,
          estimatedTokens: 0,
          savedTokens: 0,
          budgetTruncated: false,
          items: [],
          timelinePivotId: options.aroundId,
        };
      }
      const chain = this.db.getTimelineAround(
        pivot,
        Math.ceil(limit / 2),
        Math.floor(limit / 2),
        branch
      );
      this.db.touchMemories([pivot.id], now);
      const cards = chain.map((rec) =>
        this.toIndexCard(rec, rec.id === pivot.id ? 1.0 : 0.7, {
          bm25: 0,
          vector: 0,
          graph: 0,
          recency: this.computeRecency(rec, now),
        })
      );
      return this.packIndexCards(cards, chain, 'timeline', maxTokens, projectId, pivot.id);
    }

    const query = options.query?.trim() ?? '';
    const sinceTs = parseTimeExpression(options.since, now, 'past') ?? undefined;
    const sqlFilters: SearchFilterOptions = {
      projectId: options.scope === 'global' ? undefined : projectId,
      scope: options.scope ?? 'all',
      branch,
      kinds: options.kinds,
      since: sinceTs,
      includeSuperseded: options.includeSuperseded,
      now,
    };

    if (!query) {
      const recent = this.db.listMemories({ ...sqlFilters, limit: limit * 2 });
      const filtered = this.applyTagFilter(recent, options.tags);
      if (mode === 'full') {
        const sliced = filtered.slice(0, limit);
        this.db.touchMemories(
          sliced.map((r) => r.id),
          now
        );
        return this.packFullRecords(sliced, maxTokens, options.excerptQuery, projectId);
      }

      const cards = filtered.slice(0, limit).map((rec) =>
        this.toIndexCard(rec, this.computeRecency(rec, now) * rec.importance, {
          bm25: 0,
          vector: 0,
          graph: 0,
          recency: this.computeRecency(rec, now),
        })
      );
      return this.packIndexCards(cards, filtered.slice(0, limit), 'index', maxTokens, projectId);
    }

    // --- Quad-Hybrid Scoring (SQL-pushed filters prevent noise truncation) ---

    // Signal 1: Code & CJK-aware FTS5 BM25
    const ftsQuery = buildSafeFtsQuery(query);
    const bm25Hits = ftsQuery
      ? this.db.searchMemoriesFts(ftsQuery, { ...sqlFilters, limit: 60 })
      : [];
    const bm25Rank = new Map<string, number>();
    bm25Hits.forEach((h, idx) => bm25Rank.set(h.memoryId, idx + 1));

    // Signal 2: Dense Vector Cosine Similarity (matched to exact embedding providerId)
    const embeddedQuery = await embedText(this.embedder, query);
    const candidateVectors = this.db.getCandidateVectors(embeddedQuery.providerId, {
      ...sqlFilters,
      limit: 800,
    });
    const vectorScored = candidateVectors
      .map((item) => ({
        memoryId: item.memoryId,
        sim: cosineSimilarity(embeddedQuery.vector, item.vector),
      }))
      .filter((item) => item.sim >= 0.18)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, 50);
    const vectorRank = new Map<string, number>();
    const vectorSim = new Map<string, number>();
    vectorScored.forEach((v, idx) => {
      vectorRank.set(v.memoryId, idx + 1);
      vectorSim.set(v.memoryId, v.sim);
    });

    // Signal 3: Knowledge Graph 2-Hop Spreading Activation
    const graphScores = this.graph.spreadingActivation(query, sqlFilters);
    const graphSorted = Array.from(graphScores.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40);
    const graphRank = new Map<string, number>();
    graphSorted.forEach(([memId], idx) => graphRank.set(memId, idx + 1));

    const candidateIds = new Set<string>([
      ...bm25Rank.keys(),
      ...vectorRank.keys(),
      ...graphRank.keys(),
    ]);

    if (candidateIds.size === 0) {
      return {
        mode,
        totalFound: 0,
        returnedCount: 0,
        estimatedTokens: 0,
        savedTokens: 0,
        budgetTruncated: false,
        items: [],
      };
    }

    const candidates = this.applyTagFilter(
      this.db.getMemoriesByIds(Array.from(candidateIds)),
      options.tags
    );

    // Signal 4: Cognitive Dynamics
    const scored = candidates.map((rec) => {
      const rBm25 = bm25Rank.get(rec.id);
      const rVec = vectorRank.get(rec.id);
      const rGraph = graphRank.get(rec.id);

      const bm25Rrf = rBm25 ? 1.65 / (RRF_K + rBm25) : 0;
      const simVal = vectorSim.get(rec.id) ?? 0;
      const vecRrf = rVec ? (1.25 / (RRF_K + rVec)) * Math.min(1, simVal / 0.35) : 0;
      const graphRrf = rGraph ? 1.45 / (RRF_K + rGraph) : 0;

      const recency = this.computeRecency(rec, now);
      const accessBoost = 1 + Math.min(0.35, Math.log1p(rec.accessCount) * 0.12);
      const importanceMult = 0.75 + rec.importance * 0.5;
      const scopeMult =
        rec.projectId === projectId && rec.branch === branch
          ? 1.15
          : rec.projectId === projectId
            ? 1.05
            : 0.95;
      const supersededPenalty = rec.supersededBy ? 0.15 : 1.0;

      const terms = extractSearchTerms(query);
      const titleLower = rec.title.toLowerCase();
      let titleBonus = 1.0;
      for (const t of terms) {
        if (titleLower.includes(t)) {
          titleBonus += 0.08;
        }
      }

      const rawHybrid = bm25Rrf + vecRrf + graphRrf;
      const finalScore =
        rawHybrid *
        (0.7 + 0.3 * recency) *
        accessBoost *
        importanceMult *
        scopeMult *
        supersededPenalty *
        titleBonus;

      return {
        record: rec,
        score: Number((finalScore * 100).toFixed(4)),
        signals: {
          bm25: rBm25 ? Number((1 / rBm25).toFixed(3)) : 0,
          vector: Number(simVal.toFixed(3)),
          graph: Number((graphScores.get(rec.id) ?? 0).toFixed(3)),
          recency: Number(recency.toFixed(3)),
        },
      };
    });

    scored.sort((a, b) => b.score - a.score);
    const topScored = scored.slice(0, limit);

    if (mode === 'full') {
      const topRecords = topScored.map((s) => s.record);
      this.db.touchMemories(
        topRecords.map((r) => r.id),
        now
      );
      return this.packFullRecords(topRecords, maxTokens, options.excerptQuery ?? query, projectId);
    }

    const cards = topScored.map((s) => this.toIndexCard(s.record, s.score, s.signals));
    const records = topScored.map((s) => s.record);
    this.db.touchMemories(
      records.slice(0, 3).map((r) => r.id),
      now
    );
    return this.packIndexCards(cards, records, 'index', maxTokens, projectId);
  }

  /**
   * Build an ultra-compact (<400 tokens) anti-amnesia session brief.
   * Queries each memory kind independently so high-volume observations never drown out decisions/gotchas.
   */
  async buildSessionBrief(
    project: ProjectContext = this.defaultProject,
    maxTokens = 400
  ): Promise<SessionBrief> {
    const now = Date.now();
    const baseFilter: SearchFilterOptions = {
      projectId: project.projectId,
      branch: project.branch,
      includeSuperseded: false,
      now,
    };

    const toCard = (m: MemoryRecord) =>
      this.toIndexCard(m, m.importance, {
        bm25: 0,
        vector: 0,
        graph: 0,
        recency: this.computeRecency(m, now),
      });

    const latestCheckpointRec =
      this.db.listMemories({ ...baseFilter, kinds: ['checkpoint'], limit: 1 })[0] ?? null;
    const activeTasks = this.db
      .listMemories({ ...baseFilter, kinds: ['task'], limit: 3 })
      .map(toCard);
    const recentDecisions = this.db
      .listMemories({ ...baseFilter, kinds: ['decision'], limit: 4 })
      .map(toCard);
    const topGotchas = this.db
      .listMemories({ ...baseFilter, kinds: ['gotcha'], limit: 10 })
      .sort((a, b) => b.importance - a.importance || b.updatedAt - a.updatedAt)
      .slice(0, 4)
      .map(toCard);
    const recentObservations = this.db
      .listMemories({ ...baseFilter, kinds: ['observation', 'procedure'], limit: 3 })
      .map(toCard);

    const lines: string[] = [
      `# MemoryLite Session Brief (${project.projectName} @ ${project.branch})`,
    ];

    let usedTokens = estimateTokens(lines[0]);
    const tryPush = (line: string): boolean => {
      const cost = estimateTokens(line);
      if (usedTokens + cost > maxTokens) return false;
      lines.push(line);
      usedTokens += cost;
      return true;
    };

    if (latestCheckpointRec) {
      tryPush(`\n## Latest Checkpoint [${latestCheckpointRec.id}]`);
      tryPush(`- ${latestCheckpointRec.title}: ${latestCheckpointRec.summary}`);
    }
    if (activeTasks.length > 0) {
      tryPush('\n## Active Tasks');
      for (const t of activeTasks) {
        if (!tryPush(`- [${t.id}] ${t.title}`)) break;
      }
    }
    if (topGotchas.length > 0) {
      tryPush('\n## Known Gotchas');
      for (const g of topGotchas) {
        if (!tryPush(`- [${g.id}] ${g.title}: ${g.summary.slice(0, 120)}`)) break;
      }
    }
    if (recentDecisions.length > 0) {
      tryPush('\n## Key Decisions');
      for (const d of recentDecisions) {
        if (!tryPush(`- [${d.id}] ${d.title}`)) break;
      }
    }
    if (recentObservations.length > 0) {
      tryPush('\n## Recent Activity');
      for (const o of recentObservations) {
        if (!tryPush(`- [${o.id}] (${o.kind}) ${o.title}`)) break;
      }
    }

    if (lines.length === 1) {
      lines.push(
        '\nNo prior project memories recorded yet. Use `ml_remember` or `ml_invoke` to build memory automatically.'
      );
      usedTokens = estimateTokens(lines.join('\n'));
    } else {
      tryPush('\n> Use `ml_recall(ids=[...], mode="full")` to expand any item.');
    }

    return {
      projectId: project.projectId,
      projectName: project.projectName,
      branch: project.branch,
      estimatedTokens: usedTokens,
      latestCheckpoint: latestCheckpointRec ? toCard(latestCheckpointRec) : null,
      activeTasks,
      recentDecisions,
      topGotchas,
      recentObservations,
      markdown: lines.join('\n'),
    };
  }

  /**
   * Forget memories by explicit IDs (project-scoped), tag, or high-confidence query match.
   */
  async forget(params: {
    ids?: string[];
    tag?: string;
    query?: string;
    projectId?: string;
  }): Promise<{ deletedIds: string[] }> {
    const deleted: string[] = [];
    const now = Date.now();
    const projectId = params.projectId ?? this.defaultProject.projectId;

    if (params.ids && params.ids.length > 0) {
      for (const id of params.ids) {
        if (this.db.softDeleteMemory(id, projectId, now)) {
          deleted.push(id);
        }
      }
      return { deletedIds: deleted };
    }

    if (params.tag) {
      const targetTag = params.tag.toLowerCase().trim();
      const candidates = this.db.listMemories({
        projectId,
        includeSuperseded: true,
        limit: 200,
      });
      for (const rec of candidates) {
        if (rec.tags.includes(targetTag)) {
          if (this.db.softDeleteMemory(rec.id, projectId, now)) {
            deleted.push(rec.id);
          }
        }
      }
      return { deletedIds: deleted };
    }

    if (params.query) {
      const res = await this.recall({
        query: params.query,
        projectId,
        mode: 'index',
        limit: 5,
        includeSuperseded: true,
      });
      for (const item of res.items as MemoryIndexCard[]) {
        // Require high relevance confidence before deleting by query
        if (item.score >= 2.0 && this.db.softDeleteMemory(item.id, projectId, now)) {
          deleted.push(item.id);
        }
      }
    }

    return { deletedIds: deleted };
  }

  private applyTagFilter(records: MemoryRecord[], tags?: string[]): MemoryRecord[] {
    if (!tags || tags.length === 0) return records;
    const requiredTags = tags.map((t) => t.toLowerCase());
    return records.filter((rec) => requiredTags.every((t) => rec.tags.includes(t)));
  }

  private computeRecency(rec: MemoryRecord, now: number): number {
    const ageDays = Math.max(0, (now - rec.lastAccessedAt) / (24 * 3600 * 1000));
    const halfLife = KIND_HALF_LIFE_DAYS[rec.kind] ?? 30;
    const lambda = Math.LN2 / halfLife;
    return Math.exp(-lambda * ageDays);
  }

  private toIndexCard(
    rec: MemoryRecord,
    score: number,
    signals: MemoryIndexCard['signals']
  ): MemoryIndexCard {
    return {
      id: rec.id,
      kind: rec.kind,
      scope: rec.scope,
      title: rec.title,
      summary: rec.summary.slice(0, 140),
      tags: rec.tags.slice(0, 5),
      score,
      tokenCount: rec.tokenCount,
      createdAt: rec.createdAt,
      superseded: Boolean(rec.supersededBy),
      signals,
    };
  }

  private packIndexCards(
    cards: MemoryIndexCard[],
    fullRecords: MemoryRecord[],
    mode: 'index' | 'timeline',
    maxTokens: number,
    projectId: string,
    timelinePivotId?: string
  ): RecallResult {
    const kept: MemoryIndexCard[] = [];
    let usedTokens = 0;
    let fullBaselineTokens = 0;
    let truncated = false;

    const fullMap = new Map(fullRecords.map((r) => [r.id, r]));

    for (const card of cards) {
      const cardTokens = estimateTokens(
        `${card.id} ${card.kind} ${card.title} ${card.summary} ${card.tags.join(' ')}`
      );
      if (kept.length > 0 && usedTokens + cardTokens > maxTokens) {
        truncated = true;
        break;
      }
      kept.push(card);
      usedTokens += cardTokens;
      fullBaselineTokens += fullMap.get(card.id)?.tokenCount ?? card.tokenCount;
    }

    const savedTokens = Math.max(0, fullBaselineTokens - usedTokens);
    if (savedTokens > 0) {
      this.db.recordTelemetry({
        eventType: 'recall_budget_saved',
        projectId,
        tokensSaved: savedTokens,
        tokensUsed: usedTokens,
      });
    }

    return {
      mode,
      totalFound: cards.length,
      returnedCount: kept.length,
      estimatedTokens: usedTokens,
      savedTokens,
      budgetTruncated: truncated,
      items: kept,
      timelinePivotId,
    };
  }

  private packFullRecords(
    records: MemoryRecord[],
    maxTokens: number,
    excerptQuery: string | undefined,
    projectId: string
  ): RecallResult {
    const kept: MemoryRecord[] = [];
    let usedTokens = 0;
    let rawTotalTokens = 0;
    let truncated = false;

    for (const rec of records) {
      rawTotalTokens += rec.tokenCount;
      let content = rec.content;

      const remaining = Math.max(80, maxTokens - usedTokens);
      const recTokens = estimateTokens(content);

      if (recTokens > remaining) {
        content = extractRelevantExcerpt(content, excerptQuery, remaining);
        truncated = true;
      }

      const packed: MemoryRecord = { ...rec, content };
      const cost = estimateTokens(content) + 25;
      if (kept.length > 0 && usedTokens + cost > maxTokens) {
        truncated = true;
        break;
      }
      kept.push(packed);
      usedTokens += cost;
    }

    const savedTokens = Math.max(0, rawTotalTokens - usedTokens);
    if (savedTokens > 0) {
      this.db.recordTelemetry({
        eventType: 'recall_budget_saved',
        projectId,
        tokensSaved: savedTokens,
        tokensUsed: usedTokens,
      });
    }

    return {
      mode: 'full',
      totalFound: records.length,
      returnedCount: kept.length,
      estimatedTokens: usedTokens,
      savedTokens,
      budgetTruncated: truncated,
      items: kept,
    };
  }
}

function clampImportance(val: number | undefined, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.min(1, Math.max(0.1, val));
}

/**
 * Extract the highest-signal lines from a large artifact/memory within a strict token budget
 * (accurate for both ASCII and CJK text via `estimateTokens` + `sliceToTokenBudget`).
 */
export function extractRelevantExcerpt(
  content: string,
  query: string | undefined,
  maxTokens: number
): string {
  if (estimateTokens(content) <= maxTokens) return content;

  const lines = content.split(/\r?\n/);
  const terms = query ? extractSearchTerms(query) : [];

  if (terms.length > 0 && lines.length > 6) {
    const scoredLines = lines.map((line, idx) => {
      const lower = line.toLowerCase();
      let hits = 0;
      for (const term of terms) {
        if (lower.includes(term)) hits++;
      }
      return { idx, line, hits };
    });

    const matchedIndices = scoredLines
      .filter((s) => s.hits > 0)
      .sort((a, b) => b.hits - a.hits || a.idx - b.idx)
      .slice(0, 12)
      .map((s) => s.idx);

    if (matchedIndices.length > 0) {
      const selected = new Set<number>();
      for (const idx of matchedIndices) {
        for (let d = -1; d <= 2; d++) {
          const target = idx + d;
          if (target >= 0 && target < lines.length) {
            selected.add(target);
          }
        }
      }
      const ordered = Array.from(selected).sort((a, b) => a - b);
      const chunks: string[] = [];
      let usedTokens = 16; // reserve for footer
      let prevIdx = -2;

      for (const idx of ordered) {
        const prefix = idx > prevIdx + 1 && chunks.length > 0 ? '...\n' : '';
        const candidate = `${prefix}L${idx + 1}: ${lines[idx]}`;
        const cost = estimateTokens(candidate);
        if (usedTokens + cost > maxTokens) break;
        chunks.push(candidate);
        usedTokens += cost;
        prevIdx = idx;
      }

      if (chunks.length > 0) {
        return `${chunks.join('\n')}\n\n[Excerpted ${chunks.length}/${lines.length} matching lines for query "${query}"]`;
      }
    }
  }

  const headBudget = Math.max(40, Math.floor(maxTokens * 0.62));
  const tailBudget = Math.max(25, Math.floor(maxTokens * 0.25));
  const head = sliceToTokenBudget(content, headBudget);
  const reversed = Array.from(content).reverse().join('');
  const tail = Array.from(sliceToTokenBudget(reversed, tailBudget)).reverse().join('');
  const omitted = Math.max(0, content.length - head.length - tail.length);

  return `${head}\n\n... [${omitted} chars omitted to respect token budget; pass excerpt_query to search inside] ...\n\n${tail}`;
}
