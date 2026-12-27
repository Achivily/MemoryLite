import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type {
  CatalogTool,
  ProxyConfig,
  UpstreamServerConfig,
  UpstreamStatus,
} from '../types.js';
import type { MemoryLiteDB } from '../storage/database.js';
import type { EmbeddingProvider } from '../memory/embedder.js';
import { expandEnvRecord, expandEnvVars } from '../config/store.js';
import { compactJsonSchema } from '../utils/text.js';
import { estimateTokens } from '../utils/tokenizer.js';

interface ManagedConnection {
  config: UpstreamServerConfig;
  client: Client | null;
  transport: Transport | null;
  state: UpstreamStatus['state'];
  connectingPromise: Promise<Client> | null;
  spawnCount: number;
  lastActiveAt: number | null;
  lastError: string | null;
}

export interface UpstreamCallResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  isError: boolean;
  rawText: string;
}

export class UpstreamManager {
  private readonly connections = new Map<string, ManagedConnection>();
  private reapTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: MemoryLiteDB,
    private readonly embedder: EmbeddingProvider,
    private readonly proxyConfig: ProxyConfig,
    upstreams: Record<string, UpstreamServerConfig>
  ) {
    for (const [id, cfg] of Object.entries(upstreams)) {
      this.connections.set(id, {
        config: { ...cfg, id },
        client: null,
        transport: null,
        state: cfg.enabled === false ? 'disabled' : 'idle',
        connectingPromise: null,
        spawnCount: 0,
        lastActiveAt: null,
        lastError: null,
      });
    }
    this.startIdleReaper();
  }

  private startIdleReaper(): void {
    this.reapTimer = setInterval(() => {
      void this.reapIdleConnections();
    }, 15_000);
    this.reapTimer.unref();
  }

  async reapIdleConnections(now = Date.now()): Promise<string[]> {
    const reaped: string[] = [];
    for (const [id, conn] of this.connections.entries()) {
      if (conn.state !== 'connected' || !conn.lastActiveAt) continue;
      const ttl = conn.config.idleTimeoutMs ?? this.proxyConfig.defaultIdleTimeoutMs;
      if (ttl > 0 && now - conn.lastActiveAt >= ttl) {
        await this.disconnect(id);
        reaped.push(id);
      }
    }
    return reaped;
  }

  getUpstreamConfig(serverId: string): UpstreamServerConfig | undefined {
    return this.connections.get(serverId)?.config;
  }

  listStatuses(): UpstreamStatus[] {
    const statuses: UpstreamStatus[] = [];
    for (const [id, conn] of this.connections.entries()) {
      const cachedCount = this.db.listCatalogTools(id).length;
      statuses.push({
        id,
        transport: conn.config.transport,
        enabled: conn.config.enabled !== false,
        state: conn.state,
        cachedToolCount: cachedCount,
        spawnCount: conn.spawnCount,
        lastActiveAt: conn.lastActiveAt,
        lastError: conn.lastError,
      });
    }
    return statuses;
  }

  /**
   * Lazily connect to an upstream MCP server (coalescing concurrent requests).
   */
  async ensureConnected(serverId: string): Promise<Client> {
    const conn = this.connections.get(serverId);
    if (!conn) {
      throw new Error(`Unknown upstream MCP server: "${serverId}"`);
    }
    if (conn.config.enabled === false) {
      throw new Error(`Upstream MCP server "${serverId}" is disabled.`);
    }
    if (conn.client && conn.state === 'connected') {
      conn.lastActiveAt = Date.now();
      return conn.client;
    }
    if (conn.connectingPromise) {
      return conn.connectingPromise;
    }

    conn.state = 'connecting';
    conn.lastError = null;

    conn.connectingPromise = (async () => {
      try {
        const { client, transport } = await this.openClient(conn.config);
        conn.client = client;
        conn.transport = transport;
        conn.state = 'connected';
        conn.spawnCount++;
        conn.lastActiveAt = Date.now();

        client.onclose = () => {
          if (conn.client === client) {
            conn.client = null;
            conn.transport = null;
            if (conn.state !== 'disabled') {
              conn.state = 'idle';
            }
          }
        };

        return client;
      } catch (err) {
        conn.state = 'error';
        conn.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        conn.connectingPromise = null;
      }
    })();

    return conn.connectingPromise;
  }

  private async openClient(config: UpstreamServerConfig): Promise<{ client: Client; transport: Transport }> {
    const client = new Client(
      { name: 'memorylite-proxy', version: '1.0.0' },
      { capabilities: {} }
    );

    if (config.transport === 'stdio') {
      if (!config.command) {
        throw new Error(`Upstream "${config.id}" (stdio) requires "command".`);
      }
      const expandedEnv = expandEnvRecord(config.env);
      const mergedEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) mergedEnv[k] = v;
      }
      if (expandedEnv) {
        Object.assign(mergedEnv, expandedEnv);
      }

      const transport = new StdioClientTransport({
        command: expandEnvVars(config.command),
        args: (config.args ?? []).map((a) => expandEnvVars(a)),
        env: mergedEnv,
        cwd: config.cwd ? expandEnvVars(config.cwd) : undefined,
        stderr: 'pipe',
      });
      await client.connect(transport);
      return { client, transport };
    }

    if (!config.url) {
      throw new Error(`Upstream "${config.id}" (http) requires "url".`);
    }
    const url = new URL(expandEnvVars(config.url));
    const headers = expandEnvRecord(config.headers);

    try {
      const transport = new StreamableHTTPClientTransport(url, {
        requestInit: headers ? { headers } : undefined,
      });
      await client.connect(transport);
      return { client, transport };
    } catch {
      const sseTransport = new SSEClientTransport(url, {
        requestInit: headers ? { headers } : undefined,
      });
      await client.connect(sseTransport);
      return { client, transport: sseTransport };
    }
  }

  /**
   * Connect to an upstream server, fetch all tool schemas, compact & embed them,
   * and persist to SQLite `tool_catalog` for instant future cold starts.
   */
  async syncServer(serverId: string, disconnectAfter = false): Promise<CatalogTool[]> {
    const conn = this.connections.get(serverId);
    if (!conn || conn.config.enabled === false) {
      return [];
    }

    const client = await this.ensureConnected(serverId);
    const listed = await client.listTools();
    const now = Date.now();
    const catalogTools: CatalogTool[] = [];
    const vectors = new Map<string, { provider: string; vector: Float32Array }>();

    for (const rawTool of listed.tools) {
      const qualifiedName = `${serverId}__${rawTool.name}`;
      const inputSchema = (rawTool.inputSchema ?? { type: 'object', properties: {} }) as Record<
        string,
        unknown
      >;
      const compactSchema = compactJsonSchema(inputSchema);
      const description = rawTool.description ?? '';

      const rawTokens = estimateTokens({
        name: rawTool.name,
        description,
        inputSchema,
      });
      const compactTokens = estimateTokens({
        name: rawTool.name,
        description: description.slice(0, 140),
        inputSchema: compactSchema,
      });

      const tags = Array.from(
        new Set([serverId, ...(conn.config.tags ?? [])].map((t) => t.toLowerCase()))
      );

      const tool: CatalogTool = {
        qualifiedName,
        serverId,
        toolName: rawTool.name,
        description,
        inputSchema,
        compactSchema,
        annotations: rawTool.annotations as Record<string, unknown> | undefined,
        rawTokens,
        compactTokens,
        tags,
        invokeCount: 0,
        lastInvokedAt: null,
        lastSuccessArgs: null,
        updatedAt: now,
      };
      catalogTools.push(tool);

      const propNames =
        typeof inputSchema.properties === 'object' && inputSchema.properties
          ? Object.keys(inputSchema.properties as Record<string, unknown>).join(' ')
          : '';
      const embedText = `${serverId} ${rawTool.name}\n${description}\n${tags.join(' ')}\n${propNames}`;
      const vec = await this.embedder.embed(embedText);
      vectors.set(qualifiedName, { provider: this.embedder.id, vector: vec });
    }

    this.db.replaceServerTools(serverId, catalogTools, vectors);

    if (disconnectAfter) {
      await this.disconnect(serverId);
    }

    return catalogTools;
  }

  /**
   * Sync all enabled upstream servers that either have no cached tools yet (when `onlyMissing=true`)
   * or force-refresh all enabled servers.
   */
  async syncAll(options: { onlyMissing?: boolean; disconnectAfter?: boolean } = {}): Promise<{
    synced: Record<string, number>;
    errors: Record<string, string>;
  }> {
    const synced: Record<string, number> = {};
    const errors: Record<string, string> = {};

    for (const [id, conn] of this.connections.entries()) {
      if (conn.config.enabled === false) continue;
      if (options.onlyMissing && this.db.listCatalogTools(id).length > 0) {
        continue;
      }
      try {
        const tools = await this.syncServer(id, options.disconnectAfter ?? false);
        synced[id] = tools.length;
      } catch (err) {
        errors[id] = err instanceof Error ? err.message : String(err);
      }
    }

    return { synced, errors };
  }

  /**
   * Invoke a tool on its lazily spawned upstream MCP server with timeout protection.
   */
  async callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<UpstreamCallResult> {
    const conn = this.connections.get(serverId);
    if (!conn) {
      throw new Error(`Unknown upstream server "${serverId}"`);
    }

    const client = await this.ensureConnected(serverId);
    const timeoutMs = conn.config.timeoutMs ?? this.proxyConfig.defaultCallTimeoutMs;

    const callPromise = client.callTool({
      name: toolName,
      arguments: args,
    });

    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Upstream tool "${serverId}__${toolName}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    try {
      const response = (await Promise.race([callPromise, timeoutPromise])) as {
        content?: Array<{ type: string; text?: string; [key: string]: unknown }>;
        isError?: boolean;
      };
      conn.lastActiveAt = Date.now();

      const content = Array.isArray(response.content) ? response.content : [];
      const rawText = content
        .map((item) => {
          if (item.type === 'text' && typeof item.text === 'string') {
            return item.text;
          }
          return JSON.stringify(item);
        })
        .join('\n');

      return {
        content,
        isError: Boolean(response.isError),
        rawText,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async disconnect(serverId: string): Promise<void> {
    const conn = this.connections.get(serverId);
    if (!conn) return;
    const client = conn.client;
    conn.client = null;
    conn.transport = null;
    if (conn.state !== 'disabled') {
      conn.state = 'idle';
    }
    if (client) {
      try {
        await client.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
  }

  async shutdown(): Promise<void> {
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }
    const ids = Array.from(this.connections.keys());
    await Promise.all(ids.map((id) => this.disconnect(id)));
  }
}
