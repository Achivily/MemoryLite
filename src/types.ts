export type MemoryKind =
  | 'decision'
  | 'gotcha'
  | 'fact'
  | 'procedure'
  | 'episode'
  | 'preference'
  | 'task'
  | 'observation'
  | 'artifact'
  | 'checkpoint';

export type MemoryScope = 'project' | 'branch' | 'global';

export type RecallMode = 'index' | 'timeline' | 'full';

export type UpstreamTransportType = 'stdio' | 'http';

export type PolicyAction = 'allow' | 'deny' | 'readonly';

export interface UpstreamServerConfig {
  id: string;
  transport: UpstreamTransportType;
  /** Command for stdio transport */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Endpoint URL for Streamable HTTP / SSE transport */
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  /** Idle timeout in milliseconds before reaping a lazily spawned server */
  idleTimeoutMs?: number;
  /** Request timeout in milliseconds */
  timeoutMs?: number;
  /** Optional access policy override for this server */
  policy?: PolicyAction;
  /** Optional list of tool names from this server to pin directly (hybrid mode) */
  pinnedTools?: string[];
  /** Human-readable tags for improved tool discovery */
  tags?: string[];
  description?: string;
}

export interface EmbeddingConfig {
  provider: 'local-hash' | 'ollama' | 'openai-compatible';
  /** Base URL for ollama or openai-compatible API */
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  dimensions?: number;
  timeoutMs?: number;
}

export interface ProxyConfig {
  mode: 'meta' | 'hybrid';
  /** Maximum output tokens before spilling full payload to memory */
  maxOutputTokens: number;
  /** Whether to automatically capture high-signal tool calls as observations */
  autoCapture: boolean;
  /** Whether to inject compact JIT memory hints during discover/inspect/invoke */
  autoRecall: boolean;
  /** Max tokens for JIT memory hints */
  autoRecallMaxTokens: number;
  /** Default idle timeout for lazy-spawned upstream MCP processes (ms) */
  defaultIdleTimeoutMs: number;
  /** Default upstream call timeout (ms) */
  defaultCallTimeoutMs: number;
  /** Global policy for tool invocation */
  defaultPolicy: PolicyAction;
  /** Explicit tool deny glob patterns (e.g. "*delete*", "prod-db:*") */
  denyPatterns: string[];
  /** Explicit pinned tool names exposed directly in hybrid mode */
  pinnedTools: string[];
}

export interface MemoryEngineConfig {
  defaultScope: MemoryScope;
  /** Enable secret redaction before saving memories */
  redactSecrets: boolean;
  /** Jaccard similarity threshold above which near-duplicates merge */
  dedupThreshold: number;
  /** Default token budget for recall responses */
  defaultRecallMaxTokens: number;
  /** Optional directory for automatic Markdown mirror exports */
  markdownMirrorDir?: string;
}

export interface MemoryLiteConfig {
  version: 1;
  dbPath?: string;
  embedding: EmbeddingConfig;
  proxy: ProxyConfig;
  memory: MemoryEngineConfig;
  upstreams: Record<string, UpstreamServerConfig>;
}

export interface ProjectContext {
  projectId: string;
  projectName: string;
  rootPath: string;
  branch: string;
}

export interface MemoryRecord {
  id: string;
  kind: MemoryKind;
  scope: MemoryScope;
  projectId: string;
  branch: string;
  title: string;
  content: string;
  summary: string;
  tags: string[];
  entities: string[];
  source: string;
  sourceTool?: string;
  contentHash: string;
  tokenCount: number;
  importance: number;
  accessCount: number;
  createdAt: number;
  updatedAt: number;
  lastAccessedAt: number;
  validUntil?: number | null;
  supersededBy?: string | null;
  deletedAt?: number | null;
  metadata?: Record<string, unknown>;
}

export interface MemoryIndexCard {
  id: string;
  kind: MemoryKind;
  scope: MemoryScope;
  title: string;
  summary: string;
  tags: string[];
  score: number;
  tokenCount: number;
  createdAt: number;
  superseded: boolean;
  signals: {
    bm25: number;
    vector: number;
    graph: number;
    recency: number;
  };
}

export interface RememberInput {
  content: string;
  kind?: MemoryKind;
  title?: string;
  summary?: string;
  tags?: string[];
  entities?: string[];
  scope?: MemoryScope;
  projectId?: string;
  branch?: string;
  source?: string;
  sourceTool?: string;
  importance?: number;
  supersedes?: string;
  validUntil?: number | string | null;
  metadata?: Record<string, unknown>;
  skipDedup?: boolean;
}

export interface RememberResult {
  memory: MemoryRecord;
  action: 'created' | 'merged' | 'deduplicated';
  redactedCount: number;
  entitiesExtracted: string[];
  edgesCreated: number;
}

export interface RecallOptions {
  query?: string;
  ids?: string[];
  aroundId?: string;
  mode?: RecallMode;
  scope?: MemoryScope | 'all';
  projectId?: string;
  branch?: string;
  kinds?: MemoryKind[];
  tags?: string[];
  since?: number | string;
  limit?: number;
  maxTokens?: number;
  includeSuperseded?: boolean;
  /** Optional substring/query filter when expanding an artifact or long memory */
  excerptQuery?: string;
}

export interface RecallResult {
  mode: RecallMode;
  totalFound: number;
  returnedCount: number;
  estimatedTokens: number;
  savedTokens: number;
  budgetTruncated: boolean;
  items: Array<MemoryIndexCard | MemoryRecord>;
  timelinePivotId?: string;
}

export interface GraphEntity {
  id: string;
  name: string;
  entityType: 'file' | 'symbol' | 'tool' | 'error' | 'package' | 'concept';
  projectId: string;
  mentionCount: number;
  lastSeenAt: number;
}

export interface GraphEdge {
  sourceId: string;
  targetId: string;
  relation: string;
  weight: number;
  projectId: string;
  updatedAt: number;
}

export interface CatalogTool {
  /** Fully qualified tool name: `<serverId>__<toolName>` */
  qualifiedName: string;
  serverId: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  compactSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  rawTokens: number;
  compactTokens: number;
  tags: string[];
  invokeCount: number;
  lastInvokedAt: number | null;
  lastSuccessArgs?: Record<string, unknown> | null;
  updatedAt: number;
}

export interface ToolSearchMatch {
  qualifiedName: string;
  serverId: string;
  toolName: string;
  description: string;
  score: number;
  rawTokens: number;
  readOnly: boolean;
  tags: string[];
}

export interface UpstreamStatus {
  id: string;
  transport: UpstreamTransportType;
  enabled: boolean;
  state: 'idle' | 'connecting' | 'connected' | 'error' | 'disabled';
  cachedToolCount: number;
  spawnCount: number;
  lastActiveAt: number | null;
  lastError: string | null;
}

export interface TelemetrySummary {
  totalSchemaTokensSaved: number;
  totalOutputTokensSaved: number;
  totalRecallTokensSaved: number;
  totalTokensSaved: number;
  baselineSchemaTokens: number;
  proxySchemaTokens: number;
  schemaCompressionRatio: number;
  toolDiscoveryCount: number;
  toolInvokeCount: number;
  outputSpillCount: number;
  autoCaptureCount: number;
  memoryCount: number;
  entityCount: number;
  edgeCount: number;
  catalogToolCount: number;
  upstreamCount: number;
}

export interface SpillResult {
  spilled: boolean;
  text: string;
  memoryId?: string;
  originalTokens: number;
  returnedTokens: number;
  savedTokens: number;
}

export interface SessionBrief {
  projectId: string;
  projectName: string;
  branch: string;
  estimatedTokens: number;
  latestCheckpoint: MemoryIndexCard | null;
  activeTasks: MemoryIndexCard[];
  recentDecisions: MemoryIndexCard[];
  topGotchas: MemoryIndexCard[];
  recentObservations: MemoryIndexCard[];
  markdown: string;
}
