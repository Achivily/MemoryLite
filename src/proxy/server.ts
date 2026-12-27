import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type {
  MemoryKind,
  MemoryLiteConfig,
  MemoryScope,
  ProjectContext,
  RecallMode,
} from '../types.js';
import { MemoryLiteDB } from '../storage/database.js';
import { createEmbeddingProvider, type EmbeddingProvider } from '../memory/embedder.js';
import { MemoryEngine } from '../memory/engine.js';
import { UpstreamManager } from './upstream.js';
import { ToolSearchEngine } from './tool-search.js';
import { OutputSpillGuard } from './output-guard.js';
import { AutoMemoryMiddleware } from './auto-capture.js';
import { evaluateToolPolicy } from './policy.js';
import { estimateTokens } from '../utils/tokenizer.js';
import { redactUnknown } from '../utils/redactor.js';

export interface MemoryLiteRuntime {
  config: MemoryLiteConfig;
  project: ProjectContext;
  db: MemoryLiteDB;
  embedder: EmbeddingProvider;
  memory: MemoryEngine;
  upstreams: UpstreamManager;
  toolSearch: ToolSearchEngine;
  outputGuard: OutputSpillGuard;
  autoMemory: AutoMemoryMiddleware;
  metaTools: Tool[];
  metaToolsTokenCost: number;
  close(): Promise<void>;
}

export function buildMetaTools(): Tool[] {
  return [
    {
      name: 'ml_discover',
      description: 'Search proxied MCP tools on demand and surface related project memories.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Intent, keywords, or tool name.' },
          server: { type: 'string', description: 'Upstream server filter.' },
          limit: { type: 'number' },
          include_memory: { type: 'boolean' },
        },
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'ml_inspect',
      description: 'Get compact input schema and recent usage hints for one proxied tool.',
      inputSchema: {
        type: 'object',
        properties: {
          tool_name: { type: 'string', description: 'Qualified name (server__tool).' },
          full_schema: { type: 'boolean' },
        },
        required: ['tool_name'],
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'ml_invoke',
      description: 'Lazily spawn upstream server and invoke tool; large outputs spill to memory.',
      inputSchema: {
        type: 'object',
        properties: {
          tool_name: { type: 'string' },
          arguments: { type: 'object', additionalProperties: true },
          max_output_tokens: { type: 'number' },
        },
        required: ['tool_name'],
      },
    },
    {
      name: 'ml_recall',
      description: 'Retrieve local memory progressively: index -> timeline -> full (with excerpt search).',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          ids: { type: 'array', items: { type: 'string' } },
          around_id: { type: 'string' },
          mode: { type: 'string', enum: ['index', 'timeline', 'full'] },
          scope: { type: 'string', enum: ['project', 'branch', 'global', 'all'] },
          kinds: { type: 'array', items: { type: 'string' } },
          since: { type: 'string' },
          limit: { type: 'number' },
          max_tokens: { type: 'number' },
          excerpt_query: { type: 'string' },
        },
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: 'ml_remember',
      description: 'Store a decision, gotcha, fact, procedure, preference, or task in local hybrid memory.',
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string' },
          kind: {
            type: 'string',
            enum: ['decision', 'gotcha', 'fact', 'procedure', 'episode', 'preference', 'task'],
          },
          title: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          entities: { type: 'array', items: { type: 'string' } },
          scope: { type: 'string', enum: ['project', 'branch', 'global'] },
          importance: { type: 'number' },
          supersedes: { type: 'string' },
          valid_until: { type: 'string' },
        },
        required: ['content'],
      },
    },
    {
      name: 'ml_session',
      description: 'Get compact project brief, save checkpoint, inspect token savings, or forget memories.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['brief', 'checkpoint', 'status', 'forget'] },
          content: { type: 'string' },
          title: { type: 'string' },
          ids: { type: 'array', items: { type: 'string' } },
          tag: { type: 'string' },
          query: { type: 'string' },
          max_tokens: { type: 'number' },
        },
        required: ['action'],
      },
    },
  ];
}

export function createMemoryLiteRuntime(
  config: MemoryLiteConfig,
  project: ProjectContext
): MemoryLiteRuntime {
  const dbPath = config.dbPath ?? ':memory:';
  const db = new MemoryLiteDB(dbPath);
  const embedder = createEmbeddingProvider(config.embedding);
  const memory = new MemoryEngine(db, embedder, config.memory, project);
  const upstreams = new UpstreamManager(db, embedder, config.proxy, config.upstreams);
  const toolSearch = new ToolSearchEngine(db, embedder);
  const outputGuard = new OutputSpillGuard(
    memory,
    db,
    config.proxy.maxOutputTokens,
    config.memory.redactSecrets
  );
  const autoMemory = new AutoMemoryMiddleware(memory, db, config.proxy, config.memory.redactSecrets);
  const metaTools = buildMetaTools();
  const metaToolsTokenCost = estimateTokens(metaTools);

  return {
    config,
    project,
    db,
    embedder,
    memory,
    upstreams,
    toolSearch,
    outputGuard,
    autoMemory,
    metaTools,
    metaToolsTokenCost,
    async close() {
      await upstreams.shutdown();
      db.close();
    },
  };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function createMemoryLiteMcpServer(runtime: MemoryLiteRuntime): Server {
  return buildMcpServer(runtime, {});
}

function buildMcpServer(
  runtime: MemoryLiteRuntime,
  telemetry: { lastSchemaCounts?: string }
): Server {
  const server = new Server(
    { name: 'memorylite', version: '1.0.0' },
    { capabilities: { tools: {} } }
  );

  // Build pinned tool set for hybrid mode
  const getPinnedTools = (): Tool[] => {
    if (runtime.config.proxy.mode !== 'hybrid') return [];
    const pinSet = new Set<string>(runtime.config.proxy.pinnedTools);
    for (const [id, up] of Object.entries(runtime.config.upstreams)) {
      for (const name of up.pinnedTools ?? []) {
        pinSet.add(name.includes('__') ? name : `${id}__${name}`);
      }
    }
    if (pinSet.size === 0) return [];

    const tools: Tool[] = [];
    for (const qName of pinSet) {
      const cat = runtime.db.getCatalogTool(qName);
      if (!cat) continue;
      tools.push({
        name: cat.qualifiedName,
        description: `[${cat.serverId}] ${cat.description}`,
        inputSchema: cat.compactSchema as Tool['inputSchema'],
        annotations: cat.annotations as Tool['annotations'],
      });
    }
    return tools;
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const pinned = getPinnedTools();
    const exposedTools = [...runtime.metaTools, ...pinned];
    const exposedTokens = estimateTokens(exposedTools);

    const catalog = runtime.db.listCatalogTools();
    const baselineTokens = catalog.reduce((sum, t) => sum + t.rawTokens, 0);
    const saved = Math.max(0, baselineTokens - exposedTokens);

    const counts = `${catalog.length}/${exposedTools.length}`;
    if (saved > 0 && telemetry.lastSchemaCounts !== counts) {
      runtime.db.recordTelemetry({
        eventType: 'schema_proxy_saved',
        projectId: runtime.project.projectId,
        tokensSaved: saved,
        tokensUsed: exposedTokens,
        metadata: {
          catalogToolCount: catalog.length,
          exposedToolCount: exposedTools.length,
        },
      });
    }

    telemetry.lastSchemaCounts = counts;
    return { tools: exposedTools };
  });

  const invokeUpstreamTool = async (
    toolName: string,
    args: Record<string, unknown>,
    maxOutputTokens?: number
  ) => {
    const started = performance.now();
    let catalogTool = runtime.db.getCatalogTool(toolName);

    // If catalog has not been synced yet for a configured server prefix, sync on demand
    if (!catalogTool && toolName.includes('__')) {
      const [serverId] = toolName.split('__');
      if (serverId && runtime.upstreams.getUpstreamConfig(serverId)) {
        await runtime.upstreams.syncServer(serverId, false);
        catalogTool = runtime.db.getCatalogTool(toolName);
      }
    }

    if (!catalogTool) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Tool "${toolName}" not found in MemoryLite catalog. Call ml_discover(query="...") first to find available tools.`,
          },
        ],
      };
    }

    const upstreamCfg = runtime.upstreams.getUpstreamConfig(catalogTool.serverId);
    const policy = evaluateToolPolicy(catalogTool, runtime.config.proxy, upstreamCfg);
    if (!policy.allowed) {
      return {
        isError: true,
        content: [{ type: 'text', text: `[Policy Blocked] ${policy.reason}` }],
      };
    }

    try {
      const result = await runtime.upstreams.callTool(
        catalogTool.serverId,
        catalogTool.toolName,
        args
      );

      const hasText = result.content.some((block) => block.type === 'text');
      const guarded = hasText ? await runtime.outputGuard.guard({
        qualifiedToolName: catalogTool.qualifiedName,
        serverId: catalogTool.serverId,
        rawOutput: result.rawText,
        project: runtime.project,
        maxOutputTokens,
        isError: result.isError,
      }) : undefined;

      const latencyMs = Number((performance.now() - started).toFixed(2));
      runtime.db.recordTelemetry({
        eventType: 'tool_invoke',
        projectId: runtime.project.projectId,
        serverId: catalogTool.serverId,
        toolName: catalogTool.qualifiedName,
        tokensUsed: guarded?.returnedTokens ?? 0,
        latencyMs,
      });

      if (!result.isError) {
        const safeArgs = runtime.config.memory.redactSecrets
          ? redactUnknown(args) as Record<string, unknown>
          : args;
        runtime.db.recordToolInvokeSuccess(catalogTool.qualifiedName, safeArgs);
      }

      const capturedId = await runtime.autoMemory.captureToolCall({
        qualifiedToolName: catalogTool.qualifiedName,
        serverId: catalogTool.serverId,
        args,
        outputText: result.rawText,
        isError: result.isError,
        spilledMemoryId: guarded?.memoryId,
        project: runtime.project,
      });

      let finalText = guarded?.text ?? '';

      // On errors, surface relevant historical gotchas immediately to help the agent self-heal
      if (result.isError) {
        const hints = await runtime.autoMemory.getJitHints({
          query: `${catalogTool.qualifiedName} ${result.rawText.slice(0, 200)}`,
          project: runtime.project,
          limit: 2,
          maxTokens: 140,
        });
        const filteredHints = hints.filter((h) => h.id !== capturedId);
        if (filteredHints.length > 0) {
          finalText += `\n\n[MemoryLite Related Past Gotchas]\n${filteredHints
            .map((h) => `- [${h.id}] (${h.kind}) ${h.title}: ${h.summary}`)
            .join('\n')}`;
        }
      }

      if (hasText && finalText === result.rawText) {
        return { isError: result.isError, content: result.content };
      }
      let hasPendingText = hasText || finalText.length > 0;
      const content = result.content.flatMap((block) => {
        if (block.type !== 'text') return [block];
        if (!hasPendingText) return [];
        hasPendingText = false;
        return [{ ...block, text: finalText }];
      });
      if (hasPendingText) content.push({ type: 'text', text: finalText });

      return { isError: result.isError, content };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await runtime.autoMemory.captureToolCall({
        qualifiedToolName: catalogTool.qualifiedName,
        serverId: catalogTool.serverId,
        args,
        outputText: message,
        isError: true,
        project: runtime.project,
      });
      return {
        isError: true,
        content: [{ type: 'text', text: `Upstream invocation failed for "${catalogTool.qualifiedName}": ${message}` }],
      };
    }
  };

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;

    if (name === 'ml_discover') {
      const started = performance.now();
      const query = typeof args.query === 'string' ? args.query : '';
      const serverFilter = typeof args.server === 'string' ? args.server.trim() || undefined : undefined;
      const limit = finiteNumber(args.limit) ?? 8;
      const includeMemory = args.include_memory !== false;

      // Lazy initial catalog hydration if configured upstreams haven't been indexed yet
      if (serverFilter !== undefined) {
        if (runtime.upstreams.getUpstreamConfig(serverFilter) && runtime.db.listCatalogTools(serverFilter).length === 0) {
          await runtime.upstreams.syncServer(serverFilter);
        }
      } else {
        await runtime.upstreams.syncAll({ onlyMissing: true });
      }

      const tools = await runtime.toolSearch.search({
        query,
        server: serverFilter,
        limit,
      });

      const memoryHints =
        includeMemory && query
          ? await runtime.autoMemory.getJitHints({
              query,
              project: runtime.project,
              limit: 3,
            })
          : [];

      const payload = {
        query: query || '*',
        tools,
        related_memories: memoryHints.map((m) => ({
          id: m.id,
          kind: m.kind,
          title: m.title,
          summary: m.summary,
          score: m.score,
        })),
        next_step:
          tools.length > 0
            ? 'Call ml_inspect(tool_name) for schema, then ml_invoke(tool_name, arguments).'
            : 'No matching tools found. Check configured upstreams via ml_session(action="status").',
      };

      const latencyMs = Number((performance.now() - started).toFixed(2));
      runtime.db.recordTelemetry({
        eventType: 'tool_discover',
        projectId: runtime.project.projectId,
        tokensUsed: estimateTokens(payload),
        latencyMs,
      });

      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    }

    if (name === 'ml_inspect') {
      const toolName = typeof args.tool_name === 'string' ? args.tool_name : '';
      const fullSchema = args.full_schema === true;
      const tool = runtime.db.getCatalogTool(toolName);
      if (!tool) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Tool "${toolName}" not found. Run ml_discover first.` }],
        };
      }

      const hints = await runtime.autoMemory.getJitHints({
        query: `${tool.qualifiedName} ${tool.toolName} ${tool.serverId}`,
        project: runtime.project,
        limit: 2,
        maxTokens: 120,
      });

      const payload = {
        qualifiedName: tool.qualifiedName,
        serverId: tool.serverId,
        toolName: tool.toolName,
        description: tool.description,
        inputSchema: fullSchema ? tool.inputSchema : tool.compactSchema,
        schemaTokens: fullSchema ? tool.rawTokens : tool.compactTokens,
        savedSchemaTokens: fullSchema ? 0 : Math.max(0, tool.rawTokens - tool.compactTokens),
        lastSuccessArgs: tool.lastSuccessArgs ?? undefined,
        relatedMemories: hints.map((h) => ({ id: h.id, kind: h.kind, title: h.title, summary: h.summary })),
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    }

    if (name === 'ml_invoke') {
      const toolName = typeof args.tool_name === 'string' ? args.tool_name : '';
      const toolArgs =
        args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : {};
      const maxOutputTokens = finiteNumber(args.max_output_tokens);
      return invokeUpstreamTool(toolName, toolArgs, maxOutputTokens);
    }

    if (name === 'ml_recall') {
      const result = await runtime.memory.recall({
        query: typeof args.query === 'string' ? args.query : undefined,
        ids: Array.isArray(args.ids) ? args.ids.map(String) : undefined,
        aroundId: typeof args.around_id === 'string' ? args.around_id : undefined,
        mode: typeof args.mode === 'string' ? (args.mode as RecallMode) : undefined,
        scope: typeof args.scope === 'string' ? (args.scope as MemoryScope | 'all') : undefined,
        kinds: Array.isArray(args.kinds) ? (args.kinds as MemoryKind[]) : undefined,
        since: typeof args.since === 'string' ? args.since : undefined,
        limit: finiteNumber(args.limit),
        maxTokens: finiteNumber(args.max_tokens),
        excerptQuery: typeof args.excerpt_query === 'string' ? args.excerpt_query : undefined,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }

    if (name === 'ml_remember') {
      const content = typeof args.content === 'string' ? args.content : '';
      if (!content.trim()) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'ml_remember requires non-empty "content".' }],
        };
      }
      const saved = await runtime.memory.remember({
        content,
        kind: typeof args.kind === 'string' ? (args.kind as MemoryKind) : undefined,
        title: typeof args.title === 'string' ? args.title : undefined,
        tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
        entities: Array.isArray(args.entities) ? args.entities.map(String) : undefined,
        scope: typeof args.scope === 'string' ? (args.scope as MemoryScope) : undefined,
        importance: finiteNumber(args.importance),
        supersedes: typeof args.supersedes === 'string' ? args.supersedes : undefined,
        validUntil: typeof args.valid_until === 'string' ? args.valid_until : undefined,
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                id: saved.memory.id,
                action: saved.action,
                kind: saved.memory.kind,
                scope: saved.memory.scope,
                title: saved.memory.title,
                redactedSecrets: saved.redactedCount,
                entitiesLinked: saved.entitiesExtracted.length,
                graphEdgesCreated: saved.edgesCreated,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (name === 'ml_session') {
      const action = typeof args.action === 'string' ? args.action : 'status';

      if (action === 'brief') {
        const maxTokens = finiteNumber(args.max_tokens) ?? 400;
        const brief = await runtime.memory.buildSessionBrief(runtime.project, maxTokens);
        return {
          content: [{ type: 'text', text: brief.markdown }],
        };
      }

      if (action === 'checkpoint') {
        const content = typeof args.content === 'string' ? args.content : '';
        if (!content.trim()) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'ml_session(action="checkpoint") requires "content".' }],
          };
        }
        const saved = await runtime.memory.remember({
          kind: 'checkpoint',
          scope: 'branch',
          title: typeof args.title === 'string' ? args.title : `Session checkpoint (${runtime.project.branch})`,
          content,
          tags: ['checkpoint', runtime.project.branch],
          importance: 0.85,
          skipDedup: true,
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                checkpointId: saved.memory.id,
                project: runtime.project.projectName,
                branch: runtime.project.branch,
              }),
            },
          ],
        };
      }

      if (action === 'forget') {
        const res = await runtime.memory.forget({
          ids: Array.isArray(args.ids) ? args.ids.map(String) : undefined,
          tag: typeof args.tag === 'string' ? args.tag : undefined,
          query: typeof args.query === 'string' ? args.query : undefined,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(res) }],
        };
      }

      const telemetry = runtime.db.getTelemetrySummary(
        runtime.metaToolsTokenCost,
        Object.keys(runtime.config.upstreams).length
      );
      const upstreams = runtime.upstreams.listStatuses();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                project: runtime.project,
                telemetry,
                upstreams,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    // Hybrid mode: direct invocation of pinned upstream tools
    if (runtime.config.proxy.mode === 'hybrid') {
      return invokeUpstreamTool(name, args);
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool "${name}". Use ml_discover to find proxied tools.` }],
    };
  });

  return server;
}

export async function startStdioProxy(runtime: MemoryLiteRuntime): Promise<Server> {
  const server = createMemoryLiteMcpServer(runtime);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

function isLoopback(hostname: string): boolean {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(hostname.toLowerCase());
}

function sendHttpError(res: http.ServerResponse, status: number, error: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error }));
}

export async function startHttpProxy(
  runtime: MemoryLiteRuntime,
  options: { host?: string; port?: number; authToken?: string } = {}
): Promise<{ server: http.Server; url: string; close: () => Promise<void> }> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 3847;
  const urlHost = host.includes(':') ? `[${host}]` : host;
  const loopback = isLoopback(urlHost);
  const token = options.authToken ?? process.env.MEMORYLITE_HTTP_TOKEN;
  if (token && /\s/.test(token)) {
    throw new Error('MemoryLite HTTP authentication token must not contain whitespace.');
  }
  if (!loopback && !token) {
    throw new Error('Binding MemoryLite HTTP outside loopback requires an authentication token.');
  }
  const expectedToken = token ? Buffer.from(token) : undefined;
  // HTTP is stateless and creates one MCP server per request. Share the listener's telemetry state.
  const telemetry = {};

  const httpServer = http.createServer(async (req, res) => {
    let cleanup: (() => Promise<void>) | undefined;
    try {
      const authority = req.headersDistinct.host;
      const origin = req.headersDistinct.origin;
      const authorization = req.headersDistinct.authorization;
      if (authority?.length !== 1 || (origin && origin.length !== 1) ||
          (authorization && authorization.length !== 1)) {
        sendHttpError(res, 400, 'Invalid request headers.');
        return;
      }

      let requestOrigin: URL;
      let url: URL;
      try {
        const hostHeader = authority[0]!;
        if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]+)?$/i.test(hostHeader)) {
          throw new Error('Invalid Host');
        }
        requestOrigin = new URL(`http://${hostHeader}`);
        const target = req.url ?? '/';
        if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\')) {
          throw new Error('Invalid request target');
        }
        url = new URL(target, requestOrigin);
      } catch {
        sendHttpError(res, 400, 'Invalid request URL or Host.');
        return;
      }

      if (loopback && (!isLoopback(requestOrigin.hostname) ||
          (origin && origin[0] !== requestOrigin.origin))) {
        sendHttpError(res, 403, 'Host or Origin is forbidden.');
        return;
      }

      if (expectedToken) {
        const supplied = /^Bearer ([^\s]+)$/i.exec(authorization?.[0] ?? '')?.[1];
        const candidate = Buffer.from(supplied ?? '');
        if (candidate.length !== expectedToken.length || !timingSafeEqual(candidate, expectedToken)) {
          res.setHeader('WWW-Authenticate', 'Bearer');
          sendHttpError(res, 401, 'Unauthorized.');
          return;
        }
      }

      if (url.pathname === '/health' && req.method === 'GET') {
        const payload = {
          ok: true,
          service: 'memorylite-mcp-proxy',
          project: runtime.project.projectName,
          catalogTools: runtime.db.listCatalogTools().length,
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
        return;
      }

      if (url.pathname === '/mcp') {
        const mcpServer = buildMcpServer(runtime, telemetry);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        let closed: Promise<void> | undefined;
        cleanup = () => closed ??= Promise.resolve().then(() => mcpServer.close()).catch(() => {});
        await mcpServer.connect(transport);
        res.once('close', cleanup);
        if (res.destroyed) {
          await cleanup();
          return;
        }
        await transport.handleRequest(req, res);
        return;
      }

      sendHttpError(res, 404, 'Not found. Use POST /mcp or GET /health.');
    } catch {
      if (cleanup) await cleanup();
      if (!res.destroyed && !res.writableEnded) {
        if (res.headersSent) res.destroy();
        else sendHttpError(res, 500, 'Internal server error.');
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const boundUrl = `http://${urlHost}:${actualPort}/mcp`;

  return {
    server: httpServer,
    url: boundUrl,
    close: async () => {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
