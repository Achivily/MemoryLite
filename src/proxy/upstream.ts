import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type {
  CatalogTool,
  ProxyConfig,
  UpstreamServerConfig,
  UpstreamStatus,
} from '../types.js';
import type { MemoryLiteDB } from '../storage/database.js';
import { embedText, type EmbeddingProvider } from '../memory/embedder.js';
import { expandEnvRecord, expandEnvVars } from '../config/store.js';
import { compactJsonSchema } from '../utils/text.js';
import { estimateTokens } from '../utils/tokenizer.js';

const STDIO_ENV = /^(?:PATH|HOME|USER|USERNAME|USERPROFILE|HOMEDRIVE|HOMEPATH|LOGNAME|SHELL|LANG|LC_ALL|LC_CTYPE|TMPDIR|TEMP|TMP|TERM|COLORTERM|TZ|NODE_ENV|NODE_EXTRA_CA_CERTS|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME|XDG_STATE_HOME|SYSTEMROOT|SystemRoot|SYSTEMDRIVE|COMSPEC|APPDATA|LOCALAPPDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROCESSOR_ARCHITECTURE)$/;
const MAX_TOOL_PAGES = 50;

interface ManagedConnection {
  config: UpstreamServerConfig;
  client: Client | null;
  state: UpstreamStatus['state'];
  connectingPromise: Promise<Client> | null;
  connectController: AbortController | null;
  closingPromise: Promise<void> | null;
  disconnectWhenIdle: Client | null;
  inFlightCount: number;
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
  private shuttingDown = false;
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
        state: cfg.enabled === false ? 'disabled' : 'idle',
        connectingPromise: null,
        connectController: null,
        closingPromise: null,
        disconnectWhenIdle: null,
        inFlightCount: 0,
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
      if (conn.state !== 'connected' || conn.inFlightCount > 0 || conn.lastActiveAt === null) continue;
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
    while (conn.closingPromise) await conn.closingPromise;
    this.assertRunning();
    if (conn.client && conn.state === 'connected') {
      conn.lastActiveAt = Date.now();
      return conn.client;
    }
    if (conn.connectingPromise) {
      return conn.connectingPromise;
    }

    conn.state = 'connecting';
    conn.lastError = null;
    const controller = new AbortController();
    conn.connectController = controller;

    conn.connectingPromise = (async () => {
      try {
        const client = await this.openClient(conn.config, controller.signal);
        if (this.shuttingDown || controller.signal.aborted) {
          await client.close();
          throw new Error(`Connection to upstream "${serverId}" was cancelled.`);
        }
        if (!client.transport) {
          throw new Error(`Upstream "${serverId}" closed during initialization.`);
        }
        conn.client = client;
        conn.state = 'connected';
        conn.spawnCount++;
        conn.lastActiveAt = Date.now();

        client.onclose = () => {
          if (conn.client === client) {
            conn.client = null;
            conn.disconnectWhenIdle = null;
            conn.state = 'idle';
          }
        };

        return client;
      } catch (err) {
        if (!controller.signal.aborted) {
          conn.state = 'error';
          conn.lastError = err instanceof Error ? err.message : String(err);
        }
        throw err;
      } finally {
        conn.connectController = null;
        conn.connectingPromise = null;
      }
    })();

    return conn.connectingPromise;
  }

  private assertRunning(): void {
    if (this.shuttingDown) throw new Error('Upstream manager is shutting down.');
  }

  private requestTimeout(config: UpstreamServerConfig): number {
    return config.timeoutMs ?? this.proxyConfig.defaultCallTimeoutMs;
  }

  private async openClient(config: UpstreamServerConfig, signal: AbortSignal): Promise<Client> {
    const timeout = this.requestTimeout(config);
    const deadline = performance.now() + timeout;

    const connect = async (transport: Transport): Promise<Client> => {
      signal.throwIfAborted();
      const client = new Client(
        { name: 'memorylite-proxy', version: '1.0.0' },
        { capabilities: {} }
      );

      // The SDK also closes on initialization failure. Await that same teardown.
      const closeTransport = transport.close.bind(transport);
      let closing: Promise<void> | undefined;
      transport.close = () => closing ??= Promise.resolve().then(closeTransport).catch(() => {});

      const remaining = Math.max(1, deadline - performance.now());
      let timer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const interrupted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => {
          reject(new Error(`Connecting to upstream "${config.id}" timed out after ${timeout}ms.`));
        }, remaining);
      });
      try {
        // The outer timeout also covers transport startup and the initialized notification.
        await Promise.race([client.connect(transport, { timeout: remaining }), interrupted]);
        return client;
      } catch (err) {
        await transport.close();
        throw err;
      } finally {
        clearTimeout(timer);
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    };

    if (config.transport === 'stdio') {
      if (!config.command) {
        throw new Error(`Upstream "${config.id}" (stdio) requires "command".`);
      }
      const env: Record<string, string | undefined> = {};
      // The SDK merges its own defaults first. Undefined values suppress extra defaults at spawn.
      for (const key of DEFAULT_INHERITED_ENV_VARS) env[key] = undefined;
      const envKey = (key: string) => process.platform === 'win32' ? key.toUpperCase() : key;
      for (const [key, value] of Object.entries(process.env)) {
        const name = envKey(key);
        if (value !== undefined && !value.startsWith('()') && STDIO_ENV.test(name)) {
          env[name] = value;
        }
      }
      for (const [key, value] of Object.entries(expandEnvRecord(config.env) ?? {})) {
        env[envKey(key)] = value;
      }

      return connect(new StdioClientTransport({
        command: expandEnvVars(config.command),
        args: (config.args ?? []).map((a) => expandEnvVars(a)),
        env: env as Record<string, string>,
        cwd: config.cwd ? expandEnvVars(config.cwd) : undefined,
        stderr: 'ignore',
      }));
    }

    if (!config.url) {
      throw new Error(`Upstream "${config.id}" (http) requires "url".`);
    }
    const url = new URL(expandEnvVars(config.url));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`Upstream "${config.id}" requires an HTTP or HTTPS URL.`);
    }
    const headers = expandEnvRecord(config.headers);
    const options = { requestInit: headers ? { headers } : undefined };

    try {
      return await connect(new StreamableHTTPClientTransport(url, options));
    } catch (err) {
      // A legacy SSE endpoint may reject an initialization POST or answer with a different media type.
      if (!(err instanceof StreamableHTTPError) || ![-1, 404, 405, 415].includes(err.code ?? 0)) {
        throw err;
      }
      return connect(new SSEClientTransport(url, options));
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

    conn.inFlightCount++;
    let client: Client | undefined;
    try {
      client = await this.ensureConnected(serverId);
      this.assertRunning();
      const tools: Awaited<ReturnType<Client['listTools']>>['tools'] = [];
      try {
        let cursor: string | undefined;
        const seenCursors = new Set<string>();
        const deadline = performance.now() + this.requestTimeout(conn.config);
        for (let page = 0; page < MAX_TOOL_PAGES; page++) {
          const timeout = deadline - performance.now();
          if (timeout <= 0) throw new Error(`Listing tools for upstream "${serverId}" timed out.`);
          const listed = await client.listTools(cursor === undefined ? undefined : { cursor }, { timeout });
          tools.push(...listed.tools);
          cursor = listed.nextCursor;
          if (cursor === undefined) break;
          if (seenCursors.has(cursor) || page === MAX_TOOL_PAGES - 1) {
            throw new Error(`Invalid tool pagination for upstream "${serverId}": repeated cursor or more than ${MAX_TOOL_PAGES} pages.`);
          }
          seenCursors.add(cursor);
        }
      } catch (err) {
        if (conn.client === client) await this.disconnect(serverId);
        throw err;
      }

      const now = Date.now();
      const catalogTools: CatalogTool[] = [];
      const vectors = new Map<string, { provider: string; vector: Float32Array }>();

      for (const rawTool of tools) {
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
        const embeddingInput = `${serverId} ${rawTool.name}\n${description}\n${tags.join(' ')}\n${propNames}`;
        const { providerId, vector } = await embedText(this.embedder, embeddingInput);
        vectors.set(qualifiedName, { provider: providerId, vector });
      }

      this.assertRunning();
      this.db.replaceServerTools(serverId, catalogTools, vectors);

      return catalogTools;
    } finally {
      if (disconnectAfter && client && conn.client === client) conn.disconnectWhenIdle = client;
      await this.releaseConnection(serverId, conn);
    }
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

    conn.inFlightCount++;
    try {
      const client = await this.ensureConnected(serverId);
      this.assertRunning();
      const response = await client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout: this.requestTimeout(conn.config) }
      ) as { content?: UpstreamCallResult['content']; isError?: boolean };

      const content = Array.isArray(response.content) ? response.content : [];
      const rawText = content.flatMap((item) =>
        item.type === 'text' && typeof item.text === 'string' ? [item.text] : []
      ).join('\n');

      return { content, isError: Boolean(response.isError), rawText };
    } finally {
      await this.releaseConnection(serverId, conn);
    }
  }

  private async releaseConnection(serverId: string, conn: ManagedConnection): Promise<void> {
    conn.inFlightCount--;
    conn.lastActiveAt = Date.now();
    if (conn.inFlightCount === 0 && conn.disconnectWhenIdle === conn.client && conn.client) {
      await this.disconnect(serverId);
    }
  }

  async disconnect(serverId: string): Promise<void> {
    const conn = this.connections.get(serverId);
    if (!conn) return;
    if (conn.closingPromise) return conn.closingPromise;

    const { client, connectingPromise, connectController } = conn;
    conn.client = null;
    conn.disconnectWhenIdle = null;
    if (conn.state !== 'disabled') conn.state = 'idle';

    conn.closingPromise = Promise.resolve().then(async () => {
      connectController?.abort();
      await Promise.allSettled([connectingPromise, client?.close()]);
    }).finally(() => {
      conn.closingPromise = null;
    });
    return conn.closingPromise;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }
    const ids = Array.from(this.connections.keys());
    await Promise.all(ids.map((id) => this.disconnect(id)));
  }
}
