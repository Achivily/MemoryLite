import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createDefaultConfig, saveConfig } from '../src/config/store.js';
import { createMemoryLiteRuntime, startHttpProxy } from '../src/proxy/server.js';
import type { ProjectContext } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const FIXTURE_SERVER = path.join(ROOT_DIR, 'tests', 'fixtures', 'mock-upstream-server.ts');
const CLI_DIST = path.join(ROOT_DIR, 'dist', 'cli.js');

const TEST_PROJECT: ProjectContext = {
  projectId: 'e2e-proj-01',
  projectName: 'MemoryLiteE2E',
  rootPath: ROOT_DIR,
  branch: 'main',
};

function rawHttpRequest(
  host: string,
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host,
        port,
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('MemoryLite End-to-End MCP Proxy', () => {
  let tmpDir: string;
  let configPath: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memorylite-e2e-'));
    configPath = path.join(tmpDir, 'config.json');
    dbPath = path.join(tmpDir, 'memorylite.db');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('proxies 80+ upstream tools behind 6 meta-tools over Stdio with lazy spawn, spill shield, auto-capture, JIT recall, and policy guard', async () => {
    const cfg = createDefaultConfig();
    cfg.dbPath = dbPath;
    cfg.proxy.maxOutputTokens = 350;
    cfg.proxy.denyPatterns = ['github__delete_repository'];
    cfg.upstreams = {
      github: {
        id: 'github',
        transport: 'stdio',
        command: process.execPath,
        args: [FIXTURE_SERVER, '--suite', 'github', '--count', '40'],
        idleTimeoutMs: 60_000,
        tags: ['git', 'vcs', 'ci'],
      },
      postgres: {
        id: 'postgres',
        transport: 'stdio',
        command: process.execPath,
        args: [FIXTURE_SERVER, '--suite', 'postgres', '--count', '38'],
        idleTimeoutMs: 60_000,
        policy: 'readonly',
        tags: ['database', 'sql'],
      },
    };
    saveConfig(cfg, configPath);

    // Pre-sync tool catalog and disconnect so proxy cold-starts with ZERO spawned upstream processes
    const prepRuntime = createMemoryLiteRuntime(cfg, TEST_PROJECT);
    const synced = await prepRuntime.upstreams.syncAll({ disconnectAfter: true });
    expect(synced.synced.github).toBe(44);
    expect(synced.synced.postgres).toBe(41);
    await prepRuntime.close();

    // Connect real MCP Client to MemoryLite over Stdio
    const client = new Client({ name: 'test-coding-agent', version: '1.0.0' }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_DIST, 'serve', '--config', configPath],
      env: {
        ...process.env,
        MEMORYLITE_HOME: tmpDir,
        MEMORYLITE_PROJECT: TEST_PROJECT.projectId,
      },
      stderr: 'pipe',
    });

    await client.connect(transport);

    try {
      // 1. Verify ultra-minimal 6 meta-tool surface instead of 85 raw tools
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual([
        'ml_discover',
        'ml_inspect',
        'ml_invoke',
        'ml_recall',
        'ml_remember',
        'ml_session',
      ]);

      // 2. Verify zero upstreams spawned on startup (lazy spawn)
      const statusBefore = await client.callTool({
        name: 'ml_session',
        arguments: { action: 'status' },
      });
      const statusBeforeJson = JSON.parse(
        (statusBefore.content as Array<{ text: string }>)[0]!.text
      );
      expect(statusBeforeJson.telemetry.catalogToolCount).toBe(85);
      expect(statusBeforeJson.telemetry.schemaCompressionRatio).toBeGreaterThan(0.92);
      expect(
        statusBeforeJson.upstreams.every((u: { spawnCount: number }) => u.spawnCount === 0)
      ).toBe(true);

      // 3. Seed a project gotcha and verify JIT Recall during ml_discover
      await client.callTool({
        name: 'ml_remember',
        arguments: {
          kind: 'gotcha',
          title: 'PR base branch convention',
          content: 'Always target release/v2 instead of main when calling github__create_pull_request.',
          tags: ['github', 'pr'],
        },
      });

      const discovered = await client.callTool({
        name: 'ml_discover',
        arguments: { query: 'create pull request github', limit: 5 },
      });
      const discJson = JSON.parse((discovered.content as Array<{ text: string }>)[0]!.text);
      expect(discJson.tools[0].qualifiedName).toBe('github__create_pull_request');
      expect(discJson.related_memories.length).toBeGreaterThan(0);
      expect(discJson.related_memories[0].title).toContain('PR base branch convention');

      // 4. Inspect compact schema on demand
      const inspected = await client.callTool({
        name: 'ml_inspect',
        arguments: { tool_name: 'github__create_pull_request' },
      });
      const inspJson = JSON.parse((inspected.content as Array<{ text: string }>)[0]!.text);
      expect(inspJson.inputSchema.required).toContain('title');
      expect(inspJson.relatedMemories.length).toBeGreaterThan(0);

      // 5. Policy guard blocks explicit denyPatterns & readonly mutations
      const denied = await client.callTool({
        name: 'ml_invoke',
        arguments: {
          tool_name: 'github__delete_repository',
          arguments: { owner: 'Achivily', repo: 'MemoryLite' },
        },
      });
      expect(denied.isError).toBe(true);
      expect((denied.content as Array<{ text: string }>)[0]!.text).toContain('Policy Blocked');

      const readonlyBlocked = await client.callTool({
        name: 'ml_invoke',
        arguments: {
          tool_name: 'postgres__run_migration',
          arguments: { name: '001_init.sql' },
        },
      });
      expect(readonlyBlocked.isError).toBe(true);
      expect((readonlyBlocked.content as Array<{ text: string }>)[0]!.text).toContain(
        'policy="readonly"'
      );

      // 6. Invoke read-only tool -> lazily spawns postgres, auto-captures observation
      const sqlOut = await client.callTool({
        name: 'ml_invoke',
        arguments: {
          tool_name: 'postgres__query_sql',
          arguments: { sql: 'SELECT count(*) FROM users' },
        },
      });
      expect(sqlOut.isError).not.toBe(true);
      expect((sqlOut.content as Array<{ text: string }>)[0]!.text).toContain('Executed postgres.query_sql');

      // 7. Invoke huge-output tool -> Smart Output Spill Shield saves full log & redacts embedded secret
      const logOut = await client.callTool({
        name: 'ml_invoke',
        arguments: {
          tool_name: 'github__dump_ci_logs',
          arguments: { job_id: 'build-99', lines: 500 },
        },
      });
      const logText = (logOut.content as Array<{ text: string }>)[0]!.text;
      expect(logText).toContain('[MemoryLite Output Shield]');
      expect(logText).toContain('ECONNREFUSED');
      expect(logText).not.toContain('supersecret99');

      const memIdMatch = logText.match(/mem_[a-f0-9-]+/);
      expect(memIdMatch).not.toBeNull();
      const artifactId = memIdMatch![0]!;

      // 8. Drill into spilled artifact via ml_recall(excerpt_query)
      const drill = await client.callTool({
        name: 'ml_recall',
        arguments: {
          ids: [artifactId],
          mode: 'full',
          excerpt_query: 'redisClient ECONNREFUSED',
          max_tokens: 300,
        },
      });
      const drillJson = JSON.parse((drill.content as Array<{ text: string }>)[0]!.text);
      expect(drillJson.items[0].content).toContain('src/cache/redisClient.ts:88');
      expect(drillJson.items[0].content).not.toContain('supersecret99');

      // 9. Error tool auto-captures as gotcha
      const errOut = await client.callTool({
        name: 'ml_invoke',
        arguments: {
          tool_name: 'postgres__trigger_flaky_error',
          arguments: { reason: 'deadlock_orders_v2' },
        },
      });
      expect(errOut.isError).toBe(true);

      const gotchaRecall = await client.callTool({
        name: 'ml_recall',
        arguments: { query: 'deadlock orders_v2', kinds: ['gotcha'] },
      });
      const gotchaJson = JSON.parse((gotchaRecall.content as Array<{ text: string }>)[0]!.text);
      expect(gotchaJson.returnedCount).toBeGreaterThan(0);

      // 10. Check cumulative telemetry
      const statusAfter = await client.callTool({
        name: 'ml_session',
        arguments: { action: 'status' },
      });
      const afterJson = JSON.parse((statusAfter.content as Array<{ text: string }>)[0]!.text);
      expect(afterJson.telemetry.totalSchemaTokensSaved).toBeGreaterThan(5000);
      expect(afterJson.telemetry.totalOutputTokensSaved).toBeGreaterThan(2000);
      expect(afterJson.telemetry.outputSpillCount).toBe(1);
    } finally {
      await client.close();
    }
  });

  it('supports Hybrid Pin Mode and Streamable HTTP transport with Idle Reap', async () => {
    const cfg = createDefaultConfig();
    cfg.dbPath = dbPath;
    cfg.proxy.mode = 'hybrid';
    cfg.proxy.pinnedTools = ['postgres__query_sql'];
    cfg.upstreams = {
      postgres: {
        id: 'postgres',
        transport: 'stdio',
        command: process.execPath,
        args: [FIXTURE_SERVER, '--suite', 'postgres', '--count', '10'],
        idleTimeoutMs: 50,
      },
    };

    const runtime = createMemoryLiteRuntime(cfg, TEST_PROJECT);
    await runtime.upstreams.syncServer('postgres', true);

    const httpProxy = await startHttpProxy(runtime, { host: '127.0.0.1', port: 0 });
    const client = new Client({ name: 'http-agent', version: '1.0.0' }, { capabilities: {} });

    try {
      // Health check
      const healthRes = await fetch(httpProxy.url.replace('/mcp', '/health'));
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { ok: boolean; catalogTools: number };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.catalogTools).toBe(13);

      const transport = new StreamableHTTPClientTransport(new URL(httpProxy.url));
      await client.connect(transport);

      // Hybrid mode exposes 6 meta-tools + 1 pinned tool directly
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toContain('postgres__query_sql');
      expect(tools.tools.length).toBe(7);

      // Direct call to pinned tool works seamlessly
      const callRes = await client.callTool({
        name: 'postgres__query_sql',
        arguments: { sql: 'SELECT 1' },
      });
      expect(callRes.isError).not.toBe(true);

      // Wait briefly and verify idle reaper cleanly closes idle subprocess
      await new Promise((r) => setTimeout(r, 70));
      const reaped = await runtime.upstreams.reapIdleConnections();
      expect(reaped).toContain('postgres');
      expect(runtime.upstreams.listStatuses()[0]?.state).toBe('idle');
    } finally {
      await client.close();
      await httpProxy.close();
      await runtime.close();
    }
  });

  it('rejects malicious Host and cross-origin Origin headers on the loopback HTTP proxy', async () => {
    const cfg = createDefaultConfig();
    cfg.dbPath = dbPath;
    const runtime = createMemoryLiteRuntime(cfg, TEST_PROJECT);
    const httpProxy = await startHttpProxy(runtime, { host: '127.0.0.1', port: 0 });
    const url = new URL(httpProxy.url);
    const port = Number(url.port);

    try {
      const badHost = await rawHttpRequest(url.hostname, port, {
        path: '/health',
        headers: { Host: 'evil.com' },
      });
      expect(badHost.status).toBe(403);

      const badOrigin = await rawHttpRequest(url.hostname, port, {
        path: '/health',
        headers: { Origin: 'https://evil.com' },
      });
      expect(badOrigin.status).toBe(403);

      const health = await fetch(httpProxy.url.replace('/mcp', '/health'));
      expect(health.status).toBe(200);
    } finally {
      await httpProxy.close();
      await runtime.close();
    }
  });

  it('refuses non-loopback binding without authToken and enforces Bearer token when configured', async () => {
    const cfg = createDefaultConfig();
    cfg.dbPath = dbPath;
    const runtime = createMemoryLiteRuntime(cfg, TEST_PROJECT);

    try {
      await expect(
        startHttpProxy(runtime, { host: '0.0.0.0', port: 0 })
      ).rejects.toThrow(/requires an authentication token/);

      const httpProxy = await startHttpProxy(runtime, {
        host: '127.0.0.1',
        port: 0,
        authToken: 'test-secret-token',
      });
      try {
        const healthUrl = httpProxy.url.replace('/mcp', '/health');
        const unauthorized = await fetch(healthUrl);
        expect(unauthorized.status).toBe(401);

        const authorized = await fetch(healthUrl, {
          headers: { Authorization: 'Bearer test-secret-token' },
        });
        expect(authorized.status).toBe(200);
      } finally {
        await httpProxy.close();
      }
    } finally {
      await runtime.close();
    }
  });

  it('isolates parent NODE_AUTH_TOKEN from stdio upstreams by default and honors explicit env grants', async () => {
    const prevNodeAuth = process.env.NODE_AUTH_TOKEN;
    process.env.NODE_AUTH_TOKEN = 'synth_npm_publish_token_0001';

    const cfg = createDefaultConfig();
    cfg.dbPath = dbPath;
    cfg.upstreams = {
      isolated: {
        id: 'isolated',
        transport: 'stdio',
        command: process.execPath,
        args: [FIXTURE_SERVER, '--suite', 'postgres', '--count', '1'],
      },
      granted: {
        id: 'granted',
        transport: 'stdio',
        command: process.execPath,
        args: [FIXTURE_SERVER, '--suite', 'postgres', '--count', '1'],
        env: {
          NODE_AUTH_TOKEN: '${NODE_AUTH_TOKEN}',
          ML_EXPLICIT_GRANT: 'granted_ok',
        },
      },
    };

    const runtime = createMemoryLiteRuntime(cfg, TEST_PROJECT);
    try {
      const isoRes = await runtime.upstreams.callTool('isolated', 'query_sql', { sql: 'SELECT 1' });
      const isoParsed = JSON.parse(isoRes.rawText) as {
        envFlags: { hasNodeAuthToken: boolean; nodeAuthToken: string | null; explicitGrant: string | null };
      };
      expect(isoParsed.envFlags.hasNodeAuthToken).toBe(false);
      expect(isoParsed.envFlags.nodeAuthToken).toBeNull();

      const grantRes = await runtime.upstreams.callTool('granted', 'query_sql', { sql: 'SELECT 1' });
      const grantParsed = JSON.parse(grantRes.rawText) as {
        envFlags: { hasNodeAuthToken: boolean; nodeAuthToken: string | null; explicitGrant: string | null };
      };
      expect(grantParsed.envFlags.hasNodeAuthToken).toBe(true);
      expect(grantParsed.envFlags.nodeAuthToken).toBe('synth_npm_publish_token_0001');
      expect(grantParsed.envFlags.explicitGrant).toBe('granted_ok');
    } finally {
      await runtime.close();
      if (prevNodeAuth === undefined) {
        delete process.env.NODE_AUTH_TOKEN;
      } else {
        process.env.NODE_AUTH_TOKEN = prevNodeAuth;
      }
    }
  });
});
