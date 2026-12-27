import { randomUUID } from 'node:crypto';
import type { MemoryLiteDB, SearchFilterOptions } from '../storage/database.js';
import type { ExtractedEntity } from '../utils/text.js';
import { extractSearchTerms } from '../utils/tokenizer.js';

export interface GraphIndexResult {
  entityIds: string[];
  edgesCreated: number;
}

export class KnowledgeGraphEngine {
  constructor(private readonly db: MemoryLiteDB) {}

  indexMemoryEntities(
    memoryId: string,
    projectId: string,
    entities: ExtractedEntity[],
    kind: string,
    now = Date.now()
  ): GraphIndexResult {
    if (entities.length === 0) {
      return { entityIds: [], edgesCreated: 0 };
    }

    const entityIds: string[] = [];
    let edgesCreated = 0;

    this.db.transaction(() => {
      for (const ent of entities) {
        const entityId = this.db.upsertEntity(
          `ent_${randomUUID().slice(0, 12)}`,
          ent.name,
          ent.entityType,
          projectId,
          now
        );
        entityIds.push(entityId);
        this.db.linkMemoryEntity(
          memoryId,
          entityId,
          ent.entityType === 'file' || ent.entityType === 'error' ? 1.3 : 1.0
        );
      }

      const bounded = Array.from(new Set(entityIds)).slice(0, 8);
      const relation =
        kind === 'gotcha'
          ? 'gotcha_with'
          : kind === 'decision'
            ? 'decided_with'
            : kind === 'observation'
              ? 'observed_with'
              : 'related_to';

      for (let i = 0; i < bounded.length; i++) {
        for (let j = i + 1; j < bounded.length; j++) {
          const a = bounded[i]!;
          const b = bounded[j]!;
          const [src, dst] = a < b ? [a, b] : [b, a];
          this.db.upsertEntityEdge(src, dst, relation, projectId, 1.0, now);
          edgesCreated++;
        }
      }
    });

    return { entityIds, edgesCreated };
  }

  /**
   * 2-Hop Spreading Activation with edge-weight modulation and SQL-pushed filtering.
   */
  spreadingActivation(
    query: string,
    filters: SearchFilterOptions = {},
    extraSeedEntities: string[] = []
  ): Map<string, number> {
    const terms = [...extraSeedEntities.map((e) => e.toLowerCase()), ...extractSearchTerms(query)];
    if (terms.length === 0) return new Map();

    const seedEntities = this.db.findEntitiesByTerms(terms, filters.projectId, 14);
    if (seedEntities.length === 0) return new Map();

    const entityEnergy = new Map<string, number>();
    for (const ent of seedEntities) {
      entityEnergy.set(ent.id, 1.0);
    }

    // Hop 1 propagation
    const hop1Edges = this.db.getEntityNeighbors(Array.from(entityEnergy.keys()), 60);
    const hop1Added = new Set<string>();
    for (const edge of hop1Edges) {
      const srcEnergy = entityEnergy.get(edge.sourceId) ?? 0;
      const dstEnergy = entityEnergy.get(edge.targetId) ?? 0;
      const edgeFactor = Math.min(1.0, 0.35 + Math.log1p(edge.weight) * 0.25);

      if (srcEnergy > 0 && dstEnergy === 0) {
        const energy = srcEnergy * 0.55 * edgeFactor;
        entityEnergy.set(edge.targetId, Math.max(entityEnergy.get(edge.targetId) ?? 0, energy));
        hop1Added.add(edge.targetId);
      } else if (dstEnergy > 0 && srcEnergy === 0) {
        const energy = dstEnergy * 0.55 * edgeFactor;
        entityEnergy.set(edge.sourceId, Math.max(entityEnergy.get(edge.sourceId) ?? 0, energy));
        hop1Added.add(edge.sourceId);
      }
    }

    // Hop 2 propagation (with edgeFactor and max accumulation)
    if (hop1Added.size > 0) {
      const hop2Edges = this.db.getEntityNeighbors(Array.from(hop1Added).slice(0, 12), 40);
      for (const edge of hop2Edges) {
        const srcEnergy = entityEnergy.get(edge.sourceId) ?? 0;
        const dstEnergy = entityEnergy.get(edge.targetId) ?? 0;
        const edgeFactor = Math.min(1.0, 0.35 + Math.log1p(edge.weight) * 0.25);

        if (srcEnergy > 0 && !seedEntities.some((s) => s.id === edge.targetId)) {
          const cand = srcEnergy * 0.35 * edgeFactor;
          entityEnergy.set(edge.targetId, Math.max(entityEnergy.get(edge.targetId) ?? 0, cand));
        } else if (dstEnergy > 0 && !seedEntities.some((s) => s.id === edge.sourceId)) {
          const cand = dstEnergy * 0.35 * edgeFactor;
          entityEnergy.set(edge.sourceId, Math.max(entityEnergy.get(edge.sourceId) ?? 0, cand));
        }
      }
    }

    const links = this.db.getMemoryIdsForEntities(Array.from(entityEnergy.keys()), {
      ...filters,
      limit: 100,
    });
    const memoryScores = new Map<string, number>();
    for (const link of links) {
      const energy = entityEnergy.get(link.entityId) ?? 0;
      if (energy <= 0) continue;
      const contribution = energy * link.weight;
      memoryScores.set(link.memoryId, (memoryScores.get(link.memoryId) ?? 0) + contribution);
    }

    return memoryScores;
  }
}
