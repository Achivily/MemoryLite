import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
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
          tool_name: 'run_tests',
          tool_response: '24 tests passed in 0.8s',
        }),
      });
      expect(postMsg).toContain('Captured mem_');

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

      // POST /api/remember
      const createRes = await fetch(`${studio.url}/api/remember`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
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
});
