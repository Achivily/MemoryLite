import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../src/config/store.js';
import { importFromClientFile } from '../src/integrations/importer.js';
import { handleHookEvent, installProjectHooks } from '../src/integrations/hooks.js';
import { createMemoryLiteRuntime } from '../src/proxy/server.js';
import { startDashboardServer } from '../src/ui/dashboard.js';
import type { ProjectContext } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CLI_DIST = path.join(ROOT_DIR, 'dist', 'cli.js');

const TEST_PROJECT: ProjectContext = {
  projectId: 'ui-integ-01',
  projectName: 'MemoryLiteUI',
  rootPath: ROOT_DIR,
  branch: 'feat/test',
};

function rawHttpRequest(
  host: string,
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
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
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          })
        );
      }
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('Client Importer, Anti-Amnesia Hooks, CLI & Web Studio', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memorylite-int-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('imports existing MCP configs, creates backup, and rewrites client config safely', () => {
    const clientFile = path.join(tmpDir, 'mcp.json');
    fs.writeFileSync(
      clientFile,
      JSON.stringify(
        {
          mcpServers: {
            github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
            linear: { url: 'https://mcp.linear.app/sse' },
            disabledOne: { command: 'echo', disabled: true },
          },
        },
        null,
        2
      )
    );

    const result = importFromClientFile({
      config: createDefaultConfig(),
      filePath: clientFile,
      client: 'cursor',
      rewriteClient: true,
    });

    expect(result.importedIds).toEqual(['github', 'linear']);
    expect(result.skippedIds).toEqual(['disabledOne']);
    expect(result.rewrittenClientConfig).toBe(true);
    expect(result.backupFile && fs.existsSync(result.backupFile)).toBe(true);

    const rewritten = JSON.parse(fs.readFileSync(clientFile, 'utf8'));
    expect(Object.keys(rewritten.mcpServers)).toEqual(['memorylite']);
    expect(result.config.upstreams.github?.transport).toBe('stdio');
    expect(result.config.upstreams.linear?.transport).toBe('http');
  });

  it('installs Claude Code hooks and executes session-start / pre-compact / post-tool handlers', async () => {
    const fakeRepo = path.join(tmpDir, 'repo');
    fs.mkdirSync(fakeRepo, { recursive: true });

    const installed = installProjectHooks({ projectRoot: fakeRepo, agent: 'claude-code' });
    expect(fs.existsSync(installed.writtenPath)).toBe(true);
    const settings = JSON.parse(fs.readFileSync(installed.writtenPath, 'utf8'));
    expect(settings.hooks.SessionStart).toBeDefined();
    expect(settings.hooks.PreCompact).toBeDefined();

    const cfg = createDefaultConfig();
    cfg.dbPath = path.join(tmpDir, 'hooks.db');
    const runtime = createMemoryLiteRuntime(cfg, TEST_PROJECT);

    try {
      const compactMsg = await handleHookEvent({
        event: 'pre-compact',
        memory: runtime.memory,
        project: TEST_PROJECT,
        stdinPayload: JSON.stringify({
          summary: 'Finished OAuth PKCE handler; pending refresh token rotation tests.',
        }),
      });
      expect(compactMsg).toContain('Saved pre-compaction checkpoint');

      const postMsg = await handleHookEvent({
        event: 'post-tool',
        memory: runtime.memory,
        project: TEST_PROJECT,
        stdinPayload: JSON.stringify({
          tool_name: 'run_tests_sk-proj-syntheticsecretvalue1234567890',
          tool_response: {
            status: 'ok',
            credential: 'synth-cred-never-store',
            passphrase: 'synth-passphrase-never-store',
          },
        }),
      });
      expect(postMsg).toContain('Captured mem_');
      const capturedId = /mem_[a-f0-9-]+/.exec(postMsg)?.[0];
      expect(capturedId).toBeDefined();
      const stored = runtime.db.getMemoryById(capturedId!);
      expect(stored?.content).not.toContain('synth-cred-never-store');
      expect(stored?.content).not.toContain('synth-passphrase-never-store');
      expect(stored?.sourceTool).not.toContain('syntheticsecretvalue1234567890');
      expect(JSON.stringify(stored?.metadata ?? {})).not.toContain('synth-cred-never-store');
      const ftsLeak = runtime.db.searchMemoriesFts('"synth" OR "syntheticsecretvalue1234567890"', {
        projectId: TEST_PROJECT.projectId,
      });
      expect(ftsLeak.length).toBe(0);

      const brief = await handleHookEvent({
        event: 'session-start',
        memory: runtime.memory,
        project: TEST_PROJECT,
      });
      expect(brief).toContain('MemoryLite Session Brief');
      expect(brief).toContain('OAuth PKCE');
    } finally {
      await runtime.close();
    }
  });

  it('serves Web Studio HTML and full JSON API', async () => {
    const cfg = createDefaultConfig();
    cfg.dbPath = path.join(tmpDir, 'studio.db');
    const runtime = createMemoryLiteRuntime(cfg, TEST_PROJECT);
    const studio = await startDashboardServer(runtime, { host: '127.0.0.1', port: 0 });

    try {
      const htmlRes = await fetch(studio.url);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('MemoryLite Studio');

      // POST /api/remember (requires X-MemoryLite-Token even without Origin)
      const createRes = await fetch(`${studio.url}/api/remember`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-MemoryLite-Token': studio.csrfToken,
        },
        body: JSON.stringify({
          title: 'Deploy checklist',
          kind: 'procedure',
          content: 'Always run `npm test` before tagging release in src/cli.ts.',
          tags: ['release'],
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { memory: { id: string } };

      // GET /api/recall
      const recallRes = await fetch(`${studio.url}/api/recall?q=Deploy+checklist&mode=index`);
      const recalled = (await recallRes.json()) as { returnedCount: number; items: Array<{ id: string }> };
      expect(recalled.returnedCount).toBeGreaterThan(0);
      expect(recalled.items[0]?.id).toBe(created.memory.id);

      // GET /api/graph & /api/summary
      const graphRes = await fetch(`${studio.url}/api/graph`);
      const graph = (await graphRes.json()) as { nodes: unknown[] };
      expect(graph.nodes.length).toBeGreaterThan(0);

      const sumRes = await fetch(`${studio.url}/api/summary`);
      const sum = (await sumRes.json()) as { telemetry: { memoryCount: number } };
      expect(sum.telemetry.memoryCount).toBe(1);

      // DELETE /api/memories/:id
      const delRes = await fetch(`${studio.url}/api/memories/${created.memory.id}`, {
        method: 'DELETE',
        headers: { 'X-MemoryLite-Token': studio.csrfToken },
      });
      expect(delRes.status).toBe(200);
      const sumAfter = (await (await fetch(`${studio.url}/api/summary`)).json()) as {
        telemetry: { memoryCount: number };
      };
      expect(sumAfter.telemetry.memoryCount).toBe(0);
    } finally {
      await studio.close();
      await runtime.close();
    }
  });

  it('runs compiled CLI commands cleanly end-to-end', () => {
    const env = { ...process.env, MEMORYLITE_HOME: tmpDir, MEMORYLITE_PROJECT: 'cli-test-proj' };
    const run = (args: string[]) =>
      execFileSync(process.execPath, [CLI_DIST, ...args], { env, encoding: 'utf8' });

    expect(run(['init'])).toContain('Initialized MemoryLite');
    expect(run(['doctor'])).toContain('SQLite FTS5:  OK');
    expect(run(['remember', 'Prefer pnpm workspace scripts for monorepo builds', '--kind', 'preference'])).toContain(
      'CREATED mem_'
    );
    expect(run(['brief'])).toContain('MemoryLite Session Brief');
    expect(run(['stats'])).toContain('MemoryLite Telemetry Summary');
  });

  it('enforces Web Studio host/origin checks, CSRF tokens, content-type validation, and security headers', async () => {
    const cfg = createDefaultConfig();
    cfg.dbPath = path.join(tmpDir, 'studio-security.db');
    const runtime = createMemoryLiteRuntime(cfg, TEST_PROJECT);
    const studio = await startDashboardServer(runtime, { host: '127.0.0.1', port: 0 });
    const url = new URL(studio.url);
    const hostHeader = `${url.hostname}:${url.port}`;
    const port = Number(url.port);

    try {
      await expect(
        startDashboardServer(runtime, { host: '0.0.0.0', port: 0 })
      ).rejects.toThrow(/only supports loopback hosts/);

      const htmlRes = await fetch(studio.url);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(htmlRes.headers.get('x-frame-options')).toBe('DENY');
      const csp = htmlRes.headers.get('content-security-policy') ?? '';
      const nonceMatch1 = /script-src 'nonce-([^']+)'/.exec(csp);
      expect(nonceMatch1).not.toBeNull();
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      const html = await htmlRes.text();
      expect(html).toContain(`<script nonce="${nonceMatch1![1]}">`);
      expect(html).not.toMatch(/\sonclick\s*=/i);

      // Consecutive GET / must issue a fresh per-response nonce
      const htmlRes2 = await fetch(studio.url);
      const csp2 = htmlRes2.headers.get('content-security-policy') ?? '';
      const nonceMatch2 = /script-src 'nonce-([^']+)'/.exec(csp2);
      expect(nonceMatch2).not.toBeNull();
      expect(nonceMatch2![1]).not.toBe(nonceMatch1![1]);
      expect(await htmlRes2.text()).toContain(`<script nonce="${nonceMatch2![1]}">`);
      const tokenMatch = /<meta name="ml-csrf" content="([^"]+)"/.exec(html);
      expect(tokenMatch).not.toBeNull();
      const csrfToken = tokenMatch![1]!;

      const badHost = await rawHttpRequest(url.hostname, port, {
        path: '/',
        headers: { Host: 'evil.com' },
      });
      expect(badHost.status).toBe(403);

      const badOrigin = await rawHttpRequest(url.hostname, port, {
        path: '/',
        headers: { Host: hostHeader, Origin: 'https://evil.com' },
      });
      expect(badOrigin.status).toBe(403);

      // Write without Origin AND without CSRF token must also be rejected (403)
      const noOriginNoToken = await fetch(`${studio.url}/api/remember`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'should be blocked without csrf' }),
      });
      expect(noOriginNoToken.status).toBe(403);

      const wrongType = await fetch(`${studio.url}/api/remember`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', 'X-MemoryLite-Token': csrfToken },
        body: JSON.stringify({ content: 'plain text body' }),
      });
      expect(wrongType.status).toBe(415);

      const invalidJson = await fetch(`${studio.url}/api/remember`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-MemoryLite-Token': csrfToken },
        body: '{invalid json',
      });
      expect(invalidJson.status).toBe(400);

      const nullJson = await fetch(`${studio.url}/api/remember`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-MemoryLite-Token': csrfToken },
        body: 'null',
      });
      expect(nullJson.status).toBe(400);

      const payload = JSON.stringify({ content: 'Same-origin CSRF protected memory.' });
      const missingToken = await rawHttpRequest(url.hostname, port, {
        method: 'POST',
        path: '/api/remember',
        headers: {
          Host: hostHeader,
          Origin: url.origin,
          'Content-Type': 'application/json',
        },
        body: payload,
      });
      expect(missingToken.status).toBe(403);

      const withToken = await rawHttpRequest(url.hostname, port, {
        method: 'POST',
        path: '/api/remember',
        headers: {
          Host: hostHeader,
          Origin: url.origin,
          'Content-Type': 'application/json',
          'X-MemoryLite-Token': csrfToken,
        },
        body: payload,
      });
      expect(withToken.status).toBe(201);
    } finally {
      await studio.close();
      await runtime.close();
    }
  });

  it('refuses corrupted Claude settings and preserves existing hooks when appending', () => {
    const badRepo = path.join(tmpDir, 'bad-hooks-repo');
    const badDir = path.join(badRepo, '.claude');
    fs.mkdirSync(badDir, { recursive: true });
    const badPath = path.join(badDir, 'settings.local.json');
    fs.writeFileSync(badPath, '{ corrupted json');

    expect(() => installProjectHooks({ projectRoot: badRepo, agent: 'claude-code' })).toThrow();
    expect(fs.readFileSync(badPath, 'utf8')).toBe('{ corrupted json');

    const mergeRepo = path.join(tmpDir, 'merge-hooks-repo');
    const mergeDir = path.join(mergeRepo, '.claude');
    fs.mkdirSync(mergeDir, { recursive: true });
    const mergePath = path.join(mergeDir, 'settings.local.json');
    const existing = {
      permissions: { allow: ['Bash(npm test)'] },
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: 'existing-session-start' }] }],
        PreToolUse: [{ hooks: [{ type: 'command', command: 'existing-pre-tool' }] }],
      },
    };
    fs.writeFileSync(mergePath, JSON.stringify(existing, null, 2));

    installProjectHooks({ projectRoot: mergeRepo, agent: 'claude-code' });
    const merged = JSON.parse(fs.readFileSync(mergePath, 'utf8')) as {
      permissions: unknown;
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(merged.permissions).toEqual(existing.permissions);
    const sessionCommands = merged.hooks.SessionStart!.flatMap((group) =>
      group.hooks.map((hook) => hook.command)
    );
    expect(sessionCommands).toContain('existing-session-start');
    expect(sessionCommands.some((command) => command.includes('hook session-start'))).toBe(true);
    expect(merged.hooks.PreToolUse).toEqual(existing.hooks.PreToolUse);
  });
});
