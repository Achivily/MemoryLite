export * from './types.js';
export {
  detectProjectContext,
  getDefaultConfigPath,
  getDefaultDbPath,
  getMemoryLiteHome,
} from './config/paths.js';
export {
  createDefaultConfig,
  loadConfig,
  normalizeConfig,
  removeUpstream,
  saveConfig,
  upsertUpstream,
} from './config/store.js';
export { MemoryLiteDB } from './storage/database.js';
export {
  LocalHashEmbedder,
  RemoteEmbedder,
  cosineSimilarity,
  createEmbeddingProvider,
  type EmbeddingProvider,
} from './memory/embedder.js';
export { KnowledgeGraphEngine } from './memory/graph.js';
export { MemoryEngine, extractRelevantExcerpt } from './memory/engine.js';
export { exportMemoriesToMarkdown, renderMemoryMarkdown } from './memory/markdown.js';
export { evaluateToolPolicy, isToolReadOnly } from './proxy/policy.js';
export { OutputSpillGuard } from './proxy/output-guard.js';
export { AutoMemoryMiddleware } from './proxy/auto-capture.js';
export { ToolSearchEngine } from './proxy/tool-search.js';
export { UpstreamManager } from './proxy/upstream.js';
export {
  buildMetaTools,
  createMemoryLiteMcpServer,
  createMemoryLiteRuntime,
  startHttpProxy,
  startStdioProxy,
  type MemoryLiteRuntime,
} from './proxy/server.js';
export {
  discoverLocalClientConfigs,
  generateClientSnippet,
  importFromClientFile,
} from './integrations/importer.js';
export {
  buildClaudeHooksSnippet,
  handleHookEvent,
  installProjectHooks,
} from './integrations/hooks.js';
export { startDashboardServer } from './ui/dashboard.js';
export {
  buildSafeFtsQuery,
  estimateTokens,
  extractSearchTerms,
  tokenizeForIndex,
} from './utils/tokenizer.js';
export { redactSecrets, redactUnknown } from './utils/redactor.js';
export { compactJsonSchema, extractEntitiesFromText, jaccardSimilarity } from './utils/text.js';
