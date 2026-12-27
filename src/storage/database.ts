import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  CatalogTool,
  GraphEdge,
  GraphEntity,
  MemoryKind,
  MemoryRecord,
  MemoryScope,
  TelemetrySummary,
} from '../types.js';
import { ensureDirSync } from '../config/paths.js';
import { tokenizeForIndex } from '../utils/tokenizer.js';

export interface TelemetryEventInput {
  eventType:
    | 'schema_proxy_saved'
    | 'output_spill_saved'
    | 'recall_budget_saved'
    | 'tool_discover'
    | 'tool_invoke'
    | 'auto_capture';
  projectId: string;
  serverId?: string;
  toolName?: string;
  tokensSaved?: number;
  tokensUsed?: number;
  latencyMs?: number;
  metadata?: Record<string, unknown>;
}

export interface SearchFilterOptions {
  projectId?: string;
  scope?: MemoryScope | 'all';
  branch?: string;
  kinds?: MemoryKind[];
  since?: number;
  includeSuperseded?: boolean;
  now?: number;
  limit?: number;
}

interface MemoryRow {
  id: string;
  kind: MemoryKind;
  scope: MemoryScope;
  project_id: string;
  branch: string;
  title: string;
  content: string;
  summary: string;
  tags_json: string;
  entities_json: string;
  source: string;
  source_tool: string | null;
  content_hash: string;
  token_count: number;
  importance: number;
  access_count: number;
  created_at: number;
  updated_at: number;
  last_accessed_at: number;
  valid_until: number | null;
  superseded_by: string | null;
  deleted_at: number | null;
  metadata_json: string | null;
}

interface CatalogToolRow {
  qualified_name: string;
  server_id: string;
  tool_name: string;
  description: string;
  input_schema_json: string;
  compact_schema_json: string;
  annotations_json: string | null;
  raw_tokens: number;
  compact_tokens: number;
  tags_json: string;
  invoke_count: number;
  last_invoked_at: number | null;
  last_success_args_json: string | null;
  updated_at: number;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

export function float32ToBuffer(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength));
}

export function bufferToFloat32(buf: Uint8Array | ArrayBufferView): Float32Array {
  const copy = new Uint8Array(buf.byteLength);
  copy.set(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  return new Float32Array(copy.buffer);
}

export class MemoryLiteDB {
  readonly dbPath: string;
  readonly db: DatabaseSync;
  private closed = false;
  private txDepth = 0;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      ensureDirSync(path.dirname(dbPath), 0o700);
    }
    this.db = new DatabaseSync(dbPath);
    this.configurePragmas();
    this.migrate();
  }

  private configurePragmas(): void {
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        scope TEXT NOT NULL,
        project_id TEXT NOT NULL,
        branch TEXT NOT NULL DEFAULT 'default',
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        summary TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        entities_json TEXT NOT NULL DEFAULT '[]',
        source TEXT NOT NULL DEFAULT 'agent',
        source_tool TEXT,
        content_hash TEXT NOT NULL,
        token_count INTEGER NOT NULL DEFAULT 0,
        importance REAL NOT NULL DEFAULT 0.6,
        access_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_accessed_at INTEGER NOT NULL,
        valid_until INTEGER,
        superseded_by TEXT,
        deleted_at INTEGER,
        metadata_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_memories_project_created
        ON memories(project_id, created_at DESC) WHERE deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_memories_scope_kind
        ON memories(scope, kind, updated_at DESC) WHERE deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_memories_hash
        ON memories(project_id, content_hash) WHERE deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_memories_source_tool
        ON memories(source_tool) WHERE deleted_at IS NULL;

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        memory_id UNINDEXED,
        title_tokens,
        body_tokens,
        tag_tokens,
        entity_tokens,
        tokenize = 'unicode61'
      );

      CREATE TABLE IF NOT EXISTS memory_vectors (
        memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        vector BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS entities (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        normalized_name TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        project_id TEXT NOT NULL,
        mention_count INTEGER NOT NULL DEFAULT 1,
        last_seen_at INTEGER NOT NULL,
        UNIQUE(project_id, entity_type, normalized_name)
      );

      CREATE INDEX IF NOT EXISTS idx_entities_project_norm
        ON entities(project_id, normalized_name);

      CREATE TABLE IF NOT EXISTS memory_entities (
        memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        weight REAL NOT NULL DEFAULT 1.0,
        PRIMARY KEY (memory_id, entity_id)
      );

      CREATE INDEX IF NOT EXISTS idx_memory_entities_entity
        ON memory_entities(entity_id);

      CREATE TABLE IF NOT EXISTS entity_edges (
        source_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        target_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        relation TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        project_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (source_id, target_id, relation)
      );

      CREATE INDEX IF NOT EXISTS idx_entity_edges_source ON entity_edges(source_id);
      CREATE INDEX IF NOT EXISTS idx_entity_edges_target ON entity_edges(target_id);

      CREATE TABLE IF NOT EXISTS tool_catalog (
        qualified_name TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        input_schema_json TEXT NOT NULL,
        compact_schema_json TEXT NOT NULL,
        annotations_json TEXT,
        raw_tokens INTEGER NOT NULL DEFAULT 0,
        compact_tokens INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        invoke_count INTEGER NOT NULL DEFAULT 0,
        last_invoked_at INTEGER,
        last_success_args_json TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tool_catalog_server ON tool_catalog(server_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS tool_catalog_fts USING fts5(
        qualified_name UNINDEXED,
        name_tokens,
        desc_tokens,
        tag_tokens,
        tokenize = 'unicode61'
      );

      CREATE TABLE IF NOT EXISTS tool_vectors (
        qualified_name TEXT PRIMARY KEY REFERENCES tool_catalog(qualified_name) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        vector BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS telemetry_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        project_id TEXT NOT NULL,
        server_id TEXT,
        tool_name TEXT,
        tokens_saved INTEGER NOT NULL DEFAULT 0,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        latency_ms REAL NOT NULL DEFAULT 0,
        metadata_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_telemetry_type_time
        ON telemetry_events(event_type, created_at DESC);
    `);

    this.db
      .prepare(`INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '1')`)
      .run();
  }

  /**
   * Re-entrant transaction helper using SAVEPOINTs for nested calls and safe rollback error handling.
   */
  transaction<T>(fn: () => T): T {
    const depth = this.txDepth;
    const sp = `sp_${depth}`;
    if (depth === 0) {
      this.db.exec('BEGIN IMMEDIATE');
    } else {
      this.db.exec(`SAVEPOINT ${sp}`);
    }
    this.txDepth++;

    try {
      const result = fn();
      this.txDepth--;
      if (depth === 0) {
        this.db.exec('COMMIT');
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      }
      return result;
    } catch (err) {
      this.txDepth = Math.max(0, this.txDepth - 1);
      try {
        if (depth === 0) {
          this.db.exec('ROLLBACK');
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        }
      } catch {
        // Never mask the original root-cause error if SQLite already auto-rolled back
      }
      throw err;
    }
  }

  private buildMemoryWhere(
    alias: string,
    filters: SearchFilterOptions
  ): { sql: string; params: Array<string | number> } {
    const p = alias ? `${alias}.` : '';
    const clauses: string[] = [`${p}deleted_at IS NULL`];
    const params: Array<string | number> = [];
    const now = filters.now ?? Date.now();

    clauses.push(`(${p}valid_until IS NULL OR ${p}valid_until >= ?)`);
    params.push(now);

    if (filters.scope === 'global') {
      clauses.push(`${p}scope = 'global'`);
    } else if (filters.scope === 'branch' && filters.projectId && filters.branch) {
      clauses.push(`((${p}project_id = ? AND ${p}branch = ?) OR ${p}scope = 'global')`);
      params.push(filters.projectId, filters.branch);
    } else if (filters.scope === 'project' && filters.projectId) {
      if (filters.branch) {
        clauses.push(
          `((${p}project_id = ? AND (${p}scope != 'branch' OR ${p}branch = ?)) OR ${p}scope = 'global')`
        );
        params.push(filters.projectId, filters.branch);
      } else {
        clauses.push(`(${p}project_id = ? OR ${p}scope = 'global')`);
        params.push(filters.projectId);
      }
    } else if (filters.projectId) {
      if (filters.branch) {
        clauses.push(
          `((${p}project_id = ? AND (${p}scope != 'branch' OR ${p}branch = ?)) OR ${p}scope = 'global')`
        );
        params.push(filters.projectId, filters.branch);
      } else {
        clauses.push(`(${p}project_id = ? OR ${p}scope = 'global')`);
        params.push(filters.projectId);
      }
    }

    if (filters.kinds && filters.kinds.length > 0) {
      clauses.push(`${p}kind IN (${filters.kinds.map(() => '?').join(', ')})`);
      params.push(...filters.kinds);
    }

    if (filters.since !== undefined) {
      clauses.push(`${p}created_at >= ?`);
      params.push(filters.since);
    }

    if (!filters.includeSuperseded) {
      clauses.push(`${p}superseded_by IS NULL`);
    }

    return { sql: clauses.join(' AND '), params };
  }

  private rowToMemory(row: MemoryRow): MemoryRecord {
    return {
      id: row.id,
      kind: row.kind,
      scope: row.scope,
      projectId: row.project_id,
      branch: row.branch,
      title: row.title,
      content: row.content,
      summary: row.summary,
      tags: safeJsonParse<string[]>(row.tags_json, []),
      entities: safeJsonParse<string[]>(row.entities_json, []),
      source: row.source,
      sourceTool: row.source_tool ?? undefined,
      contentHash: row.content_hash,
      tokenCount: row.token_count,
      importance: row.importance,
      accessCount: row.access_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastAccessedAt: row.last_accessed_at,
      validUntil: row.valid_until,
      supersededBy: row.superseded_by,
      deletedAt: row.deleted_at,
      metadata: safeJsonParse<Record<string, unknown> | undefined>(row.metadata_json, undefined),
    };
  }

  insertMemory(record: MemoryRecord): void {
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO memories (
            id, kind, scope, project_id, branch, title, content, summary,
            tags_json, entities_json, source, source_tool, content_hash,
            token_count, importance, access_count, created_at, updated_at,
            last_accessed_at, valid_until, superseded_by, deleted_at, metadata_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.id,
          record.kind,
          record.scope,
          record.projectId,
          record.branch,
          record.title,
          record.content,
          record.summary,
          JSON.stringify(record.tags),
          JSON.stringify(record.entities),
          record.source,
          record.sourceTool ?? null,
          record.contentHash,
          record.tokenCount,
          record.importance,
          record.accessCount,
          record.createdAt,
          record.updatedAt,
          record.lastAccessedAt,
          record.validUntil ?? null,
          record.supersededBy ?? null,
          record.deletedAt ?? null,
          record.metadata ? JSON.stringify(record.metadata) : null
        );

      this.syncMemoryFts(record);
    });
  }

  updateMemory(record: MemoryRecord): void {
    this.transaction(() => {
      this.db
        .prepare(
          `UPDATE memories SET
            kind = ?, scope = ?, title = ?, content = ?, summary = ?,
            tags_json = ?, entities_json = ?, content_hash = ?, token_count = ?,
            importance = ?, updated_at = ?, last_accessed_at = ?, valid_until = ?,
            superseded_by = ?, metadata_json = ?
          WHERE id = ?`
        )
        .run(
          record.kind,
          record.scope,
          record.title,
          record.content,
          record.summary,
          JSON.stringify(record.tags),
          JSON.stringify(record.entities),
          record.contentHash,
          record.tokenCount,
          record.importance,
          record.updatedAt,
          record.lastAccessedAt,
          record.validUntil ?? null,
          record.supersededBy ?? null,
          record.metadata ? JSON.stringify(record.metadata) : null,
          record.id
        );
      this.syncMemoryFts(record);
    });
  }

  private syncMemoryFts(record: MemoryRecord): void {
    this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(record.id);
    if (record.deletedAt) return;
    this.db
      .prepare(
        `INSERT INTO memories_fts (memory_id, title_tokens, body_tokens, tag_tokens, entity_tokens)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        tokenizeForIndex(record.title),
        tokenizeForIndex(`${record.summary}\n${record.content}`),
        tokenizeForIndex(record.tags.join(' ')),
        tokenizeForIndex(`${record.entities.join(' ')} ${record.sourceTool ?? ''}`)
      );
  }

  markSuperseded(oldId: string, newId: string, now: number): boolean {
    const res = this.db
      .prepare(
        `UPDATE memories SET superseded_by = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`
      )
      .run(newId, now, oldId);
    return Number(res.changes) > 0;
  }

  softDeleteMemory(id: string, projectId?: string, now = Date.now()): boolean {
    return this.transaction(() => {
      const res = projectId
        ? this.db
            .prepare(
              `UPDATE memories SET deleted_at = ?, updated_at = ?
               WHERE id = ? AND deleted_at IS NULL AND (project_id = ? OR scope = 'global')`
            )
            .run(now, now, id, projectId)
        : this.db
            .prepare(
              `UPDATE memories SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`
            )
            .run(now, now, id);

      if (Number(res.changes) === 0) return false;

      // Clean up FTS, vector, and graph links so ghost entities do not linger
      this.db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id);
      this.db.prepare('DELETE FROM memory_vectors WHERE memory_id = ?').run(id);
      const linked = this.db
        .prepare('SELECT entity_id FROM memory_entities WHERE memory_id = ?')
        .all(id) as Array<{ entity_id: string }>;
      this.db.prepare('DELETE FROM memory_entities WHERE memory_id = ?').run(id);

      for (const row of linked) {
        this.db
          .prepare('UPDATE entities SET mention_count = MAX(0, mention_count - 1) WHERE id = ?')
          .run(row.entity_id);
      }
      this.db
        .prepare(
          `DELETE FROM entities
           WHERE mention_count <= 0
             AND id NOT IN (SELECT DISTINCT entity_id FROM memory_entities)`
        )
        .run();

      return true;
    });
  }

  touchMemories(ids: string[], now = Date.now()): void {
    if (ids.length === 0) return;
    const stmt = this.db.prepare(
      `UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?`
    );
    this.transaction(() => {
      for (const id of ids) {
        stmt.run(now, id);
      }
    });
  }

  getMemoryById(id: string, includeDeleted = false): MemoryRecord | null {
    const sql = includeDeleted
      ? 'SELECT * FROM memories WHERE id = ?'
      : 'SELECT * FROM memories WHERE id = ? AND deleted_at IS NULL';
    const row = this.db.prepare(sql).get(id) as MemoryRow | undefined;
    return row ? this.rowToMemory(row) : null;
  }

  getMemoriesByIds(ids: string[]): MemoryRecord[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`SELECT * FROM memories WHERE id IN (${placeholders}) AND deleted_at IS NULL`)
      .all(...ids) as unknown as MemoryRow[];
    const byId = new Map(rows.map((r) => [r.id, this.rowToMemory(r)]));
    return ids.map((id) => byId.get(id)).filter((m): m is MemoryRecord => Boolean(m));
  }

  findByContentHash(
    projectId: string,
    scope: MemoryScope,
    branch: string,
    contentHash: string,
    now = Date.now()
  ): MemoryRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE project_id = ?
           AND scope = ?
           AND (? != 'branch' OR branch = ?)
           AND content_hash = ?
           AND deleted_at IS NULL
           AND superseded_by IS NULL
           AND (valid_until IS NULL OR valid_until >= ?)
         LIMIT 1`
      )
      .get(projectId, scope, scope, branch, contentHash, now) as MemoryRow | undefined;
    return row ? this.rowToMemory(row) : null;
  }

  listMemories(
    filters: SearchFilterOptions & { offset?: number } = {}
  ): MemoryRecord[] {
    const { sql, params } = this.buildMemoryWhere('', filters);
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 500);
    const offset = Math.max(filters.offset ?? 0, 0);
    params.push(limit, offset);

    const rows = this.db
      .prepare(`SELECT * FROM memories WHERE ${sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params) as unknown as MemoryRow[];
    return rows.map((r) => this.rowToMemory(r));
  }

  searchMemoriesFts(
    ftsQuery: string,
    filters: SearchFilterOptions = {}
  ): Array<{ memoryId: string; bm25Score: number }> {
    const { sql, params } = this.buildMemoryWhere('m', filters);
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
    const rows = this.db
      .prepare(
        `SELECT f.memory_id AS memory_id, bm25(memories_fts, 0.0, 4.0, 1.5, 3.0, 2.5) AS rank
         FROM memories_fts f
         JOIN memories m ON m.id = f.memory_id
         WHERE memories_fts MATCH ? AND ${sql}
         ORDER BY rank ASC
         LIMIT ?`
      )
      .all(ftsQuery, ...params, limit) as Array<{ memory_id: string; rank: number }>;

    return rows.map((r) => ({
      memoryId: r.memory_id,
      bm25Score: Math.max(0.0001, -r.rank),
    }));
  }

  upsertMemoryVector(
    memoryId: string,
    provider: string,
    vector: Float32Array,
    now = Date.now()
  ): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO memory_vectors (memory_id, provider, dimensions, vector, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(memoryId, provider, vector.length, float32ToBuffer(vector), now);
  }

  getCandidateVectors(
    provider: string,
    filters: SearchFilterOptions = {}
  ): Array<{ memoryId: string; vector: Float32Array }> {
    const { sql, params } = this.buildMemoryWhere('m', filters);
    const limit = Math.min(Math.max(filters.limit ?? 800, 1), 2000);
    const rows = this.db
      .prepare(
        `SELECT v.memory_id, v.vector
         FROM memory_vectors v
         JOIN memories m ON m.id = v.memory_id
         WHERE v.provider = ? AND ${sql}
         ORDER BY m.importance DESC, m.updated_at DESC
         LIMIT ?`
      )
      .all(provider, ...params, limit) as Array<{ memory_id: string; vector: Uint8Array }>;

    return rows.map((row) => ({
      memoryId: row.memory_id,
      vector: bufferToFloat32(row.vector),
    }));
  }

  getTimelineAround(
    pivot: MemoryRecord,
    beforeCount = 4,
    afterCount = 4,
    branch?: string
  ): MemoryRecord[] {
    // Always enforce branch visibility; bind NULL when branch is absent/blank so branch-scoped records never leak
    const normalizedBranch = branch?.trim() ? branch.trim() : null;

    const before = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE deleted_at IS NULL AND project_id = ?
           AND (created_at < ? OR (created_at = ? AND id < ?))
           AND (scope != 'branch' OR branch = ?)
         ORDER BY created_at DESC, id DESC LIMIT ?`
      )
      .all(
        pivot.projectId,
        pivot.createdAt,
        pivot.createdAt,
        pivot.id,
        normalizedBranch,
        beforeCount
      ) as unknown as MemoryRow[];

    const after = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE deleted_at IS NULL AND project_id = ?
           AND (created_at > ? OR (created_at = ? AND id > ?))
           AND (scope != 'branch' OR branch = ?)
         ORDER BY created_at ASC, id ASC LIMIT ?`
      )
      .all(
        pivot.projectId,
        pivot.createdAt,
        pivot.createdAt,
        pivot.id,
        normalizedBranch,
        afterCount
      ) as unknown as MemoryRow[];

    return [
      ...before.reverse().map((r) => this.rowToMemory(r)),
      pivot,
      ...after.map((r) => this.rowToMemory(r)),
    ];
  }

  // --- Knowledge Graph Storage ---

  upsertEntity(
    id: string,
    name: string,
    entityType: GraphEntity['entityType'],
    projectId: string,
    now = Date.now()
  ): string {
    const normalized = name.toLowerCase();
    const row = this.db
      .prepare(
        `INSERT INTO entities (id, name, normalized_name, entity_type, project_id, mention_count, last_seen_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(project_id, entity_type, normalized_name)
         DO UPDATE SET mention_count = mention_count + 1, last_seen_at = excluded.last_seen_at
         RETURNING id`
      )
      .get(id, name, normalized, entityType, projectId, now) as { id: string };
    return row.id;
  }

  linkMemoryEntity(memoryId: string, entityId: string, weight = 1.0): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO memory_entities (memory_id, entity_id, weight) VALUES (?, ?, ?)`
      )
      .run(memoryId, entityId, weight);
  }

  upsertEntityEdge(
    sourceId: string,
    targetId: string,
    relation: string,
    projectId: string,
    weightDelta = 1.0,
    now = Date.now()
  ): void {
    if (sourceId === targetId) return;
    this.db
      .prepare(
        `INSERT INTO entity_edges (source_id, target_id, relation, weight, project_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_id, target_id, relation)
         DO UPDATE SET weight = MIN(weight + excluded.weight, 50.0), updated_at = excluded.updated_at`
      )
      .run(sourceId, targetId, relation, weightDelta, projectId, now);
  }

  findEntitiesByTerms(terms: string[], projectId?: string, limit = 16): GraphEntity[] {
    if (terms.length === 0) return [];
    const results = new Map<string, GraphEntity>();
    const stmt = projectId
      ? this.db.prepare(
          `SELECT id, name, entity_type, project_id, mention_count, last_seen_at
           FROM entities
           WHERE project_id = ? AND normalized_name LIKE ? ESCAPE '\\'
           ORDER BY mention_count DESC
           LIMIT 6`
        )
      : this.db.prepare(
          `SELECT id, name, entity_type, project_id, mention_count, last_seen_at
           FROM entities
           WHERE normalized_name LIKE ? ESCAPE '\\'
           ORDER BY mention_count DESC
           LIMIT 6`
        );

    for (const term of terms.slice(0, 10)) {
      if (term.length < 2) continue;
      const pattern = `%${escapeLike(term.toLowerCase())}%`;
      const rows = (
        projectId ? stmt.all(projectId, pattern) : stmt.all(pattern)
      ) as Array<{
        id: string;
        name: string;
        entity_type: GraphEntity['entityType'];
        project_id: string;
        mention_count: number;
        last_seen_at: number;
      }>;
      for (const r of rows) {
        if (!results.has(r.id)) {
          results.set(r.id, {
            id: r.id,
            name: r.name,
            entityType: r.entity_type,
            projectId: r.project_id,
            mentionCount: r.mention_count,
            lastSeenAt: r.last_seen_at,
          });
        }
        if (results.size >= limit) break;
      }
      if (results.size >= limit) break;
    }

    return Array.from(results.values());
  }

  getEntityNeighbors(entityIds: string[], limit = 60): GraphEdge[] {
    if (entityIds.length === 0) return [];
    const ph = entityIds.map(() => '?').join(', ');
    // Group parallel relations between same node pair by max weight
    const rows = this.db
      .prepare(
        `SELECT source_id, target_id, MAX(relation) AS relation, MAX(weight) AS weight,
                MAX(project_id) AS project_id, MAX(updated_at) AS updated_at
         FROM entity_edges
         WHERE source_id IN (${ph}) OR target_id IN (${ph})
         GROUP BY source_id, target_id
         ORDER BY weight DESC
         LIMIT ?`
      )
      .all(...entityIds, ...entityIds, limit) as Array<{
      source_id: string;
      target_id: string;
      relation: string;
      weight: number;
      project_id: string;
      updated_at: number;
    }>;

    return rows.map((r) => ({
      sourceId: r.source_id,
      targetId: r.target_id,
      relation: r.relation,
      weight: r.weight,
      projectId: r.project_id,
      updatedAt: r.updated_at,
    }));
  }

  getMemoryIdsForEntities(
    entityIds: string[],
    filters: SearchFilterOptions = {}
  ): Array<{ memoryId: string; entityId: string; weight: number }> {
    if (entityIds.length === 0) return [];
    const ph = entityIds.map(() => '?').join(', ');
    const { sql, params } = this.buildMemoryWhere('m', filters);
    const limit = Math.min(Math.max(filters.limit ?? 100, 1), 300);
    const rows = this.db
      .prepare(
        `SELECT me.memory_id, me.entity_id, me.weight
         FROM memory_entities me
         JOIN memories m ON m.id = me.memory_id
         WHERE me.entity_id IN (${ph}) AND ${sql}
         ORDER BY m.importance DESC, m.updated_at DESC
         LIMIT ?`
      )
      .all(...entityIds, ...params, limit) as Array<{
      memory_id: string;
      entity_id: string;
      weight: number;
    }>;

    return rows.map((r) => ({
      memoryId: r.memory_id,
      entityId: r.entity_id,
      weight: r.weight,
    }));
  }

  getGraphSnapshot(
    projectId?: string,
    maxNodes = 80
  ): { nodes: GraphEntity[]; edges: GraphEdge[] } {
    const nodeRows = (
      projectId
        ? this.db
            .prepare(
              `SELECT id, name, entity_type, project_id, mention_count, last_seen_at
               FROM entities WHERE project_id = ? AND mention_count > 0
               ORDER BY mention_count DESC, last_seen_at DESC LIMIT ?`
            )
            .all(projectId, maxNodes)
        : this.db
            .prepare(
              `SELECT id, name, entity_type, project_id, mention_count, last_seen_at
               FROM entities WHERE mention_count > 0
               ORDER BY mention_count DESC, last_seen_at DESC LIMIT ?`
            )
            .all(maxNodes)
    ) as Array<{
      id: string;
      name: string;
      entity_type: GraphEntity['entityType'];
      project_id: string;
      mention_count: number;
      last_seen_at: number;
    }>;

    const nodes: GraphEntity[] = nodeRows.map((r) => ({
      id: r.id,
      name: r.name,
      entityType: r.entity_type,
      projectId: r.project_id,
      mentionCount: r.mention_count,
      lastSeenAt: r.last_seen_at,
    }));

    if (nodes.length === 0) return { nodes: [], edges: [] };
    const nodeIds = new Set(nodes.map((n) => n.id));
    const allEdges = this.getEntityNeighbors(Array.from(nodeIds), 240);
    const edges = allEdges.filter((e) => nodeIds.has(e.sourceId) && nodeIds.has(e.targetId));
    return { nodes, edges };
  }

  // --- Tool Catalog Storage ---

  private rowToCatalogTool(row: CatalogToolRow): CatalogTool {
    return {
      qualifiedName: row.qualified_name,
      serverId: row.server_id,
      toolName: row.tool_name,
      description: row.description,
      inputSchema: safeJsonParse<Record<string, unknown>>(row.input_schema_json, {
        type: 'object',
        properties: {},
      }),
      compactSchema: safeJsonParse<Record<string, unknown>>(row.compact_schema_json, {
        type: 'object',
        properties: {},
      }),
      annotations: safeJsonParse<Record<string, unknown> | undefined>(
        row.annotations_json,
        undefined
      ),
      rawTokens: row.raw_tokens,
      compactTokens: row.compact_tokens,
      tags: safeJsonParse<string[]>(row.tags_json, []),
      invokeCount: row.invoke_count,
      lastInvokedAt: row.last_invoked_at,
      lastSuccessArgs: safeJsonParse<Record<string, unknown> | null>(
        row.last_success_args_json,
        null
      ),
      updatedAt: row.updated_at,
    };
  }

  replaceServerTools(
    serverId: string,
    tools: CatalogTool[],
    vectors?: Map<string, { provider: string; vector: Float32Array }>
  ): void {
    this.transaction(() => {
      const existing = this.db
        .prepare(
          'SELECT qualified_name, invoke_count, last_invoked_at, last_success_args_json FROM tool_catalog WHERE server_id = ?'
        )
        .all(serverId) as Array<{
        qualified_name: string;
        invoke_count: number;
        last_invoked_at: number | null;
        last_success_args_json: string | null;
      }>;
      const statsMap = new Map(existing.map((e) => [e.qualified_name, e]));

      for (const old of existing) {
        this.db
          .prepare('DELETE FROM tool_catalog_fts WHERE qualified_name = ?')
          .run(old.qualified_name);
      }
      this.db.prepare('DELETE FROM tool_catalog WHERE server_id = ?').run(serverId);

      const insertTool = this.db.prepare(`
        INSERT INTO tool_catalog (
          qualified_name, server_id, tool_name, description, input_schema_json,
          compact_schema_json, annotations_json, raw_tokens, compact_tokens,
          tags_json, invoke_count, last_invoked_at, last_success_args_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const insertFts = this.db.prepare(`
        INSERT INTO tool_catalog_fts (qualified_name, name_tokens, desc_tokens, tag_tokens)
        VALUES (?, ?, ?, ?)
      `);

      const insertVec = this.db.prepare(`
        INSERT OR REPLACE INTO tool_vectors (qualified_name, provider, dimensions, vector, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `);

      for (const tool of tools) {
        const prev = statsMap.get(tool.qualifiedName);
        insertTool.run(
          tool.qualifiedName,
          tool.serverId,
          tool.toolName,
          tool.description,
          JSON.stringify(tool.inputSchema),
          JSON.stringify(tool.compactSchema),
          tool.annotations ? JSON.stringify(tool.annotations) : null,
          tool.rawTokens,
          tool.compactTokens,
          JSON.stringify(tool.tags),
          prev?.invoke_count ?? tool.invokeCount,
          prev?.last_invoked_at ?? tool.lastInvokedAt,
          prev?.last_success_args_json ??
            (tool.lastSuccessArgs ? JSON.stringify(tool.lastSuccessArgs) : null),
          tool.updatedAt
        );

        const paramNames =
          tool.inputSchema &&
          typeof tool.inputSchema.properties === 'object' &&
          tool.inputSchema.properties
            ? Object.keys(tool.inputSchema.properties as Record<string, unknown>).join(' ')
            : '';

        insertFts.run(
          tool.qualifiedName,
          tokenizeForIndex(`${tool.serverId} ${tool.toolName} ${tool.qualifiedName}`),
          tokenizeForIndex(`${tool.description} ${paramNames}`),
          tokenizeForIndex(tool.tags.join(' '))
        );

        const vecEntry = vectors?.get(tool.qualifiedName);
        if (vecEntry) {
          insertVec.run(
            tool.qualifiedName,
            vecEntry.provider,
            vecEntry.vector.length,
            float32ToBuffer(vecEntry.vector),
            tool.updatedAt
          );
        }
      }
    });
  }

  deleteServerTools(serverId: string): void {
    this.transaction(() => {
      const existing = this.db
        .prepare('SELECT qualified_name FROM tool_catalog WHERE server_id = ?')
        .all(serverId) as Array<{ qualified_name: string }>;
      for (const row of existing) {
        this.db
          .prepare('DELETE FROM tool_catalog_fts WHERE qualified_name = ?')
          .run(row.qualified_name);
      }
      this.db.prepare('DELETE FROM tool_catalog WHERE server_id = ?').run(serverId);
    });
  }

  listCatalogTools(serverId?: string): CatalogTool[] {
    const rows = (
      serverId
        ? this.db
            .prepare(
              'SELECT * FROM tool_catalog WHERE server_id = ? ORDER BY invoke_count DESC, qualified_name ASC'
            )
            .all(serverId)
        : this.db
            .prepare('SELECT * FROM tool_catalog ORDER BY invoke_count DESC, qualified_name ASC')
            .all()
    ) as unknown as CatalogToolRow[];
    return rows.map((r) => this.rowToCatalogTool(r));
  }

  getCatalogTool(qualifiedOrBareName: string): CatalogTool | null {
    const exact = this.db
      .prepare('SELECT * FROM tool_catalog WHERE qualified_name = ?')
      .get(qualifiedOrBareName) as CatalogToolRow | undefined;
    if (exact) return this.rowToCatalogTool(exact);

    const byBare = this.db
      .prepare('SELECT * FROM tool_catalog WHERE tool_name = ? LIMIT 2')
      .all(qualifiedOrBareName) as unknown as CatalogToolRow[];
    if (byBare.length === 1 && byBare[0]) {
      return this.rowToCatalogTool(byBare[0]);
    }
    return null;
  }

  recordToolInvokeSuccess(
    qualifiedName: string,
    safeArgs: Record<string, unknown>,
    now = Date.now()
  ): void {
    this.db
      .prepare(
        `UPDATE tool_catalog
         SET invoke_count = invoke_count + 1, last_invoked_at = ?, last_success_args_json = ?
         WHERE qualified_name = ?`
      )
      .run(now, JSON.stringify(safeArgs), qualifiedName);
  }

  searchToolCatalogFts(
    ftsQuery: string,
    limit = 25,
    serverId?: string
  ): Array<{ qualifiedName: string; bm25Score: number }> {
    const rows = (
      serverId
        ? this.db
            .prepare(
              `SELECT f.qualified_name, bm25(tool_catalog_fts, 0.0, 4.0, 1.5, 2.5) AS rank
               FROM tool_catalog_fts f
               JOIN tool_catalog c ON c.qualified_name = f.qualified_name
               WHERE tool_catalog_fts MATCH ? AND c.server_id = ?
               ORDER BY rank ASC
               LIMIT ?`
            )
            .all(ftsQuery, serverId, limit)
        : this.db
            .prepare(
              `SELECT qualified_name, bm25(tool_catalog_fts, 0.0, 4.0, 1.5, 2.5) AS rank
               FROM tool_catalog_fts
               WHERE tool_catalog_fts MATCH ?
               ORDER BY rank ASC
               LIMIT ?`
            )
            .all(ftsQuery, limit)
    ) as Array<{ qualified_name: string; rank: number }>;

    return rows.map((r) => ({
      qualifiedName: r.qualified_name,
      bm25Score: Math.max(0.0001, -r.rank),
    }));
  }

  getToolVectors(provider: string): Array<{ qualifiedName: string; vector: Float32Array }> {
    const rows = this.db
      .prepare('SELECT qualified_name, vector FROM tool_vectors WHERE provider = ?')
      .all(provider) as Array<{ qualified_name: string; vector: Uint8Array }>;

    return rows.map((r) => ({
      qualifiedName: r.qualified_name,
      vector: bufferToFloat32(r.vector),
    }));
  }

  // --- Telemetry ---

  recordTelemetry(event: TelemetryEventInput, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO telemetry_events (
          event_type, project_id, server_id, tool_name,
          tokens_saved, tokens_used, latency_ms, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.eventType,
        event.projectId,
        event.serverId ?? null,
        event.toolName ?? null,
        Math.max(0, Math.round(event.tokensSaved ?? 0)),
        Math.max(0, Math.round(event.tokensUsed ?? 0)),
        event.latencyMs ?? 0,
        event.metadata ? JSON.stringify(event.metadata) : null,
        now
      );
  }

  getTelemetrySummary(proxySchemaTokens = 930, upstreamCount = 0): TelemetrySummary {
    const agg = (type: string) =>
      (this.db
        .prepare(
          `SELECT COUNT(*) AS cnt, COALESCE(SUM(tokens_saved), 0) AS saved
           FROM telemetry_events WHERE event_type = ?`
        )
        .get(type) as { cnt: number; saved: number }) ?? { cnt: 0, saved: 0 };

    const schemaAgg = agg('schema_proxy_saved');
    const spillAgg = agg('output_spill_saved');
    const recallAgg = agg('recall_budget_saved');
    const discoverAgg = agg('tool_discover');
    const invokeAgg = agg('tool_invoke');
    const captureAgg = agg('auto_capture');

    const catalogStats = this.db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(raw_tokens), 0) AS raw_sum FROM tool_catalog')
      .get() as { cnt: number; raw_sum: number };

    const memCount = (
      this.db.prepare('SELECT COUNT(*) AS cnt FROM memories WHERE deleted_at IS NULL').get() as {
        cnt: number;
      }
    ).cnt;

    const entityCount = (
      this.db.prepare('SELECT COUNT(*) AS cnt FROM entities WHERE mention_count > 0').get() as {
        cnt: number;
      }
    ).cnt;

    const edgeCount = (
      this.db.prepare('SELECT COUNT(*) AS cnt FROM entity_edges').get() as { cnt: number }
    ).cnt;

    const baselineSchemaTokens = catalogStats.raw_sum;
    const compressionRatio =
      baselineSchemaTokens > 0
        ? Math.max(0, 1 - proxySchemaTokens / baselineSchemaTokens)
        : 0;

    return {
      totalSchemaTokensSaved: schemaAgg.saved,
      totalOutputTokensSaved: spillAgg.saved,
      totalRecallTokensSaved: recallAgg.saved,
      totalTokensSaved: schemaAgg.saved + spillAgg.saved + recallAgg.saved,
      baselineSchemaTokens,
      proxySchemaTokens,
      schemaCompressionRatio: Number(compressionRatio.toFixed(4)),
      toolDiscoveryCount: discoverAgg.cnt,
      toolInvokeCount: invokeAgg.cnt,
      outputSpillCount: spillAgg.cnt,
      autoCaptureCount: captureAgg.cnt,
      memoryCount: memCount,
      entityCount,
      edgeCount,
      catalogToolCount: catalogStats.cnt,
      upstreamCount,
    };
  }

  getRecentTelemetry(limit = 50): Array<{
    id: number;
    eventType: string;
    projectId: string;
    serverId: string | null;
    toolName: string | null;
    tokensSaved: number;
    tokensUsed: number;
    latencyMs: number;
    createdAt: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, event_type, project_id, server_id, tool_name,
                tokens_saved, tokens_used, latency_ms, created_at
         FROM telemetry_events
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .all(limit) as Array<{
      id: number;
      event_type: string;
      project_id: string;
      server_id: string | null;
      tool_name: string | null;
      tokens_saved: number;
      tokens_used: number;
      latency_ms: number;
      created_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      eventType: r.event_type,
      projectId: r.project_id,
      serverId: r.server_id,
      toolName: r.tool_name,
      tokensSaved: r.tokens_saved,
      tokensUsed: r.tokens_used,
      latencyMs: r.latency_ms,
      createdAt: r.created_at,
    }));
  }

  checkIntegrity(): { ok: boolean; fts5: boolean; dbSizeBytes: number } {
    const check = this.db.prepare('PRAGMA quick_check').get() as { quick_check: string };
    let fts5 = false;
    try {
      this.db.prepare('SELECT COUNT(*) FROM memories_fts').get();
      fts5 = true;
    } catch {
      fts5 = false;
    }
    let dbSizeBytes = 0;
    if (this.dbPath !== ':memory:' && fs.existsSync(this.dbPath)) {
      dbSizeBytes = fs.statSync(this.dbPath).size;
    }
    return {
      ok: check.quick_check === 'ok',
      fts5,
      dbSizeBytes,
    };
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}
