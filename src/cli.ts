#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import type { MemoryKind, MemoryScope } from './types.js';
import {
  detectProjectContext,
  getDefaultConfigPath,
  getDefaultDbPath,
} from './config/paths.js';
import {
  createDefaultConfig,
  loadConfig,
  removeUpstream,
  saveConfig,
  upsertUpstream,
} from './config/store.js';
import {
  createMemoryLiteRuntime,
  startHttpProxy,
  startStdioProxy,
} from './proxy/server.js';
import {
  discoverLocalClientConfigs,
  generateClientSnippet,
  importFromClientFile,
} from './integrations/importer.js';
import {
  handleHookEvent,
  installProjectHooks,
  type HookAgentTarget,
} from './integrations/hooks.js';
import { exportMemoriesToMarkdown } from './memory/markdown.js';
import { startDashboardServer } from './ui/dashboard.js';

const VERSION = '1.0.0';
const MAX_STDIN_BYTES = 2 * 1024 * 1024;

function isFlagToken(arg: string): boolean {
  return (
    /^--[A-Za-z0-9][A-Za-z0-9_-]*(?:=.*)?$/.test(arg) ||
    /^-[A-Za-z]$/.test(arg)
  );
}

function parseIntFlag(
  raw: string | boolean | undefined,
  name: string,
  defaultValue: number,
  min: number,
  max: number
): number {
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`Invalid --${name}: an integer value is required`);
  }
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new Error(`Invalid --${name}: must be an integer between ${min} and ${max}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid --${name}: must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseFlags(args: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
  passthrough: string[];
} {
  const dashDashIdx = args.indexOf('--');
  const mainArgs = dashDashIdx >= 0 ? args.slice(0, dashDashIdx) : args;
  const passthrough = dashDashIdx >= 0 ? args.slice(dashDashIdx + 1) : [];

  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < mainArgs.length; i++) {
    const arg = mainArgs[i]!;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = mainArgs[i + 1];
        if (next && !isFlagToken(next)) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (/^-[A-Za-z]$/.test(arg)) {
      const key = arg.slice(1);
      const next = mainArgs[i + 1];
      if (next && !isFlagToken(next)) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }

  return { positionals, flags, passthrough };
}

function readStdinIfPiped(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onError);
    };
    const onData = (c: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += buf.length;
      if (total > MAX_STDIN_BYTES) {
        settled = true;
        cleanup();
        process.stdin.pause();
        reject(new Error('Stdin payload exceeds 2MB limit'));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve('');
    };
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
  });
}

function printHelp(): void {
  console.log(`MemoryLite v${VERSION} — Local-first Progressive MCP Proxy & Zero-Amnesia Memory Engine

Usage:
  memorylite <command> [options]

Commands:
  serve [--transport stdio|http] [--host 127.0.0.1] [--port 3847] [--token <secret>] [--mode meta|hybrid]
                               Start the unified MCP proxy server
  init                         Initialize ~/.memorylite/config.json and SQLite DB
  import [--file <path>] [--apply]
                               Discover & import MCP servers from Claude/Cursor/Windsurf/Antigravity
  add <id> -- <cmd...>         Register a stdio upstream MCP server
  add <id> --url <http-url>    Register a Streamable HTTP / SSE upstream MCP server
  remove <id>                  Remove an upstream MCP server
  list                         List configured upstream servers & cached tool counts
  sync [serverId]              Connect & index upstream tool schemas into local SQLite
  remember <text> [--kind ...] [--scope ...] [--tags a,b] [--title ...]
                               Save a memory entry from the command line
  recall <query> [--mode index|full] [--limit 8] [--max-tokens 1200]
                               Query local hybrid memory
  brief [--max-tokens 400]     Print ultra-compact anti-amnesia project brief
  export [--dir ./memory-export]
                               Export memories to human-readable Markdown files
  hooks install [--agent claude-code|cursor|generic]
                               Install SessionStart & PreCompact anti-amnesia hooks
  hook <session-start|pre-compact|post-tool>
                               Internal hook entrypoint invoked by coding agents
  stats                        Show cumulative token savings & compression ratio
  ui [--host 127.0.0.1] [--port 3848]
                               Launch local Web Studio dashboard (loopback only)
  doctor                       Run environment, SQLite FTS5, and config diagnostics
`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  if (command === 'version' || command === '--version' || command === '-v') {
    console.log(VERSION);
    return;
  }

  const { positionals, flags, passthrough } = parseFlags(argv.slice(1));
  const configPath =
    typeof flags.config === 'string' ? path.resolve(flags.config) : getDefaultConfigPath();
  const project = detectProjectContext(
    typeof flags.cwd === 'string' ? path.resolve(flags.cwd) : process.cwd()
  );

  if (command === 'init') {
    const cfg = fs.existsSync(configPath) ? loadConfig(configPath) : createDefaultConfig();
    const savedPath = saveConfig(cfg, configPath);
    const runtime = createMemoryLiteRuntime(cfg, project);
    const health = runtime.db.checkIntegrity();
    await runtime.close();

    console.log(`Initialized MemoryLite:`);
    console.log(`  Config:   ${savedPath}`);
    console.log(`  Database: ${cfg.dbPath ?? getDefaultDbPath()} (FTS5: ${health.fts5 ? 'OK' : 'MISSING'})`);
    console.log(`  Project:  ${project.projectName} (${project.projectId} @ ${project.branch})`);
    console.log(`\nAdd to your AI coding agent MCP config:\n${generateClientSnippet()}`);
    return;
  }

  if (command === 'add') {
    const id = positionals[0];
    if (!id) {
      throw new Error('Usage: memorylite add <id> -- <command> [args...] OR memorylite add <id> --url <http-url>');
    }
    const cfg = loadConfig(configPath);
    let policy: 'allow' | 'deny' | 'readonly' | undefined;
    if (flags.policy !== undefined) {
      if (
        typeof flags.policy !== 'string' ||
        !['allow', 'deny', 'readonly'].includes(flags.policy)
      ) {
        throw new Error('Invalid --policy: expected allow, deny, or readonly');
      }
      policy = flags.policy as 'allow' | 'deny' | 'readonly';
    }
    const tags =
      typeof flags.tags === 'string'
        ? flags.tags
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;

    let nextCfg = cfg;
    if (flags.url !== undefined) {
      if (typeof flags.url !== 'string' || !flags.url.trim()) {
        throw new Error('Invalid --url: a URL value is required');
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(flags.url);
      } catch {
        throw new Error('Invalid --url: malformed URL');
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Invalid --url: only http: and https: URLs are supported');
      }
      nextCfg = upsertUpstream(cfg, {
        id,
        transport: 'http',
        url: flags.url,
        policy,
        tags,
        enabled: true,
      });
    } else if (passthrough.length > 0) {
      nextCfg = upsertUpstream(cfg, {
        id,
        transport: 'stdio',
        command: passthrough[0],
        args: passthrough.slice(1),
        policy,
        tags,
        enabled: true,
      });
    } else {
      throw new Error('Provide either `-- <command> [args...]` or `--url <http-url>`.');
    }

    saveConfig(nextCfg, configPath);
    console.log(`Added upstream MCP server "${id}" to ${configPath}. Run \`memorylite sync ${id}\` to index its tools.`);
    return;
  }

  if (command === 'remove') {
    const id = positionals[0];
    if (!id) throw new Error('Usage: memorylite remove <id>');
    const cfg = loadConfig(configPath);
    const nextCfg = removeUpstream(cfg, id);
    saveConfig(nextCfg, configPath);
    const runtime = createMemoryLiteRuntime(nextCfg, project);
    runtime.db.deleteServerTools(id);
    await runtime.close();
    console.log(`Removed upstream MCP server "${id}".`);
    return;
  }

  if (command === 'import') {
    let cfg = loadConfig(configPath);
    const apply = flags.apply === true;
    const fileFlag = typeof flags.file === 'string' ? path.resolve(flags.file) : null;

    const targets = fileFlag
      ? [{ client: 'custom' as const, filePath: fileFlag }]
      : discoverLocalClientConfigs().map((d) => ({ client: d.client, filePath: d.filePath }));

    if (targets.length === 0) {
      console.log('No local MCP client configurations found. Pass `--file <path>` to import a specific file.');
      return;
    }

    for (const target of targets) {
      const result = importFromClientFile({
        config: cfg,
        filePath: target.filePath,
        client: target.client,
        rewriteClient: apply,
      });
      cfg = result.config;
      console.log(
        `[${target.client}] ${target.filePath}: ${result.importedIds.length} servers (${result.importedIds.join(', ') || 'none'})`
      );
      if (result.backupFile) {
        console.log(`  Backup created: ${result.backupFile}`);
        console.log(`  Rewritten to route all MCP calls through MemoryLite.`);
      }
    }

    if (apply) {
      saveConfig(cfg, configPath);
      console.log(`\nSaved imported upstreams to ${configPath}. Run \`memorylite sync\` to index tool schemas.`);
    } else {
      console.log('\nDry-run preview only. Re-run with `--apply` to import and rewrite client configs (with automatic backups).');
    }
    return;
  }

  // Commands below need full runtime
  const cfg = loadConfig(configPath);
  if (typeof flags.mode === 'string' && (flags.mode === 'meta' || flags.mode === 'hybrid')) {
    cfg.proxy.mode = flags.mode;
  }
  const runtime = createMemoryLiteRuntime(cfg, project);

  const registerShutdown = (
    extraClose?: () => Promise<void>,
    options: { stdinEnd?: boolean } = {}
  ) => {
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      try {
        if (extraClose) await extraClose();
        await runtime.close();
      } finally {
        process.exit(0);
      }
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    process.on('SIGHUP', () => void shutdown());
    if (options.stdinEnd) {
      process.stdin.on('end', () => void shutdown());
    }
  };

  try {
    if (command === 'serve') {
      const transport = typeof flags.transport === 'string' ? flags.transport : 'stdio';
      if (transport !== 'stdio' && transport !== 'http') {
        throw new Error(`Invalid --transport "${transport}". Expected "stdio" or "http".`);
      }
      if (transport === 'http') {
        const port = parseIntFlag(flags.port, 'port', 3847, 1, 65535);
        const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
        if (flags.token !== undefined) {
          if (typeof flags.token !== 'string' || !flags.token) {
            throw new Error('Invalid --token: a non-empty value is required');
          }
          process.env.MEMORYLITE_HTTP_TOKEN = flags.token;
        }
        const httpProxy = await startHttpProxy(runtime, { host, port });
        console.error(`MemoryLite MCP HTTP Proxy listening on ${httpProxy.url}`);
        registerShutdown(httpProxy.close);
        return;
      }

      registerShutdown(undefined, { stdinEnd: true });
      await startStdioProxy(runtime);
      return;
    }

    if (command === 'ui') {
      const port = parseIntFlag(flags.port, 'port', 3848, 1, 65535);
      const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
      const studio = await startDashboardServer(runtime, { host, port });
      console.log(`MemoryLite Studio running at ${studio.url}`);
      console.log(`Project: ${project.projectName} (${project.projectId} @ ${project.branch})`);
      registerShutdown(studio.close);
      return;
    }

    if (command === 'list') {
      const statuses = runtime.upstreams.listStatuses();
      if (statuses.length === 0) {
        console.log('No upstream MCP servers configured. Use `memorylite add` or `memorylite import`.');
      } else {
        for (const s of statuses) {
          console.log(
            `- ${s.id} [${s.transport}] state=${s.state} cached_tools=${s.cachedToolCount} enabled=${s.enabled}`
          );
        }
      }
      await runtime.close();
      return;
    }

    if (command === 'sync') {
      const targetId = positionals[0];
      if (targetId) {
        const tools = await runtime.upstreams.syncServer(targetId, true);
        console.log(`Synced "${targetId}": ${tools.length} tools indexed.`);
      } else {
        const res = await runtime.upstreams.syncAll({ onlyMissing: false, disconnectAfter: true });
        for (const [id, count] of Object.entries(res.synced)) {
          console.log(`Synced "${id}": ${count} tools indexed.`);
        }
        for (const [id, err] of Object.entries(res.errors)) {
          console.error(`Failed "${id}": ${err}`);
        }
        if (Object.keys(res.errors).length > 0) {
          process.exitCode = 1;
        }
      }
      await runtime.close();
      return;
    }

    if (command === 'remember') {
      const text = positionals.join(' ').trim() || (await readStdinIfPiped()).trim();
      if (!text) throw new Error('Usage: memorylite remember "<content>" [--kind decision] [--tags a,b]');
      const saved = await runtime.memory.remember({
        content: text,
        kind: typeof flags.kind === 'string' ? (flags.kind as MemoryKind) : undefined,
        scope: typeof flags.scope === 'string' ? (flags.scope as MemoryScope) : undefined,
        title: typeof flags.title === 'string' ? flags.title : undefined,
        tags:
          typeof flags.tags === 'string'
            ? flags.tags
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined,
        supersedes: typeof flags.supersedes === 'string' ? flags.supersedes : undefined,
      });
      console.log(
        `${saved.action.toUpperCase()} ${saved.memory.id} [${saved.memory.kind}/${saved.memory.scope}] "${saved.memory.title}" (entities=${saved.entitiesExtracted.length}, redacted=${saved.redactedCount})`
      );
      await runtime.close();
      return;
    }

    if (command === 'recall') {
      const query = positionals.join(' ').trim();
      const mode = typeof flags.mode === 'string' ? (flags.mode as 'index' | 'full') : 'index';
      const limit = parseIntFlag(flags.limit, 'limit', 8, 1, Number.MAX_SAFE_INTEGER);
      const maxTokens = parseIntFlag(
        flags['max-tokens'],
        'max-tokens',
        1200,
        1,
        Number.MAX_SAFE_INTEGER
      );
      const result = await runtime.memory.recall({
        query: query || undefined,
        mode,
        limit,
        maxTokens,
      });
      console.log(JSON.stringify(result, null, 2));
      await runtime.close();
      return;
    }

    if (command === 'brief') {
      const maxTokens = parseIntFlag(
        flags['max-tokens'],
        'max-tokens',
        400,
        1,
        Number.MAX_SAFE_INTEGER
      );
      const brief = await runtime.memory.buildSessionBrief(project, maxTokens);
      console.log(brief.markdown);
      await runtime.close();
      return;
    }

    if (command === 'export') {
      const outDir = path.resolve(
        typeof flags.dir === 'string' ? flags.dir : path.join(project.rootPath, '.memorylite-export')
      );
      const res = exportMemoriesToMarkdown(runtime.db, outDir, project.projectId);
      console.log(`Exported ${res.exportedCount} memories to ${outDir} (INDEX.md generated).`);
      await runtime.close();
      return;
    }

    if (command === 'hooks') {
      const sub = positionals[0];
      if (sub !== 'install') {
        throw new Error('Usage: memorylite hooks install [--agent claude-code|cursor|generic]');
      }
      const agent = (typeof flags.agent === 'string' ? flags.agent : 'claude-code') as HookAgentTarget;
      const installed = installProjectHooks({
        projectRoot: project.rootPath,
        agent,
      });
      console.log(`${installed.description}\nWritten to: ${installed.writtenPath}`);
      await runtime.close();
      return;
    }

    if (command === 'hook') {
      const event = positionals[0] as 'session-start' | 'pre-compact' | 'post-tool';
      if (!event || !['session-start', 'pre-compact', 'post-tool'].includes(event)) {
        throw new Error('Usage: memorylite hook <session-start|pre-compact|post-tool>');
      }
      const stdinPayload = await readStdinIfPiped();
      const out = await handleHookEvent({
        event,
        memory: runtime.memory,
        project,
        stdinPayload,
      });
      if (out) console.log(out);
      await runtime.close();
      return;
    }

    if (command === 'stats') {
      const summary = runtime.db.getTelemetrySummary(
        runtime.metaToolsTokenCost,
        Object.keys(cfg.upstreams).length
      );
      console.log(`MemoryLite Telemetry Summary (${project.projectName} @ ${project.branch})`);
      console.log(`  Indexed Tools:       ${summary.catalogToolCount} across ${summary.upstreamCount} upstreams`);
      console.log(`  Schema Baseline:     ${summary.baselineSchemaTokens.toLocaleString()} tokens`);
      console.log(`  MemoryLite Surface:  ${summary.proxySchemaTokens.toLocaleString()} tokens (6 meta-tools)`);
      console.log(`  Schema Compression:  ${(summary.schemaCompressionRatio * 100).toFixed(1)}%`);
      console.log(`  Total Tokens Saved:  ${summary.totalTokensSaved.toLocaleString()} tokens`);
      console.log(`    - Proxy Schema:    ${summary.totalSchemaTokensSaved.toLocaleString()}`);
      console.log(`    - Output Shield:   ${summary.totalOutputTokensSaved.toLocaleString()} (${summary.outputSpillCount} spills)`);
      console.log(`    - Recall Budget:   ${summary.totalRecallTokensSaved.toLocaleString()}`);
      console.log(`  Local Memory Store:  ${summary.memoryCount} memories | ${summary.entityCount} entities | ${summary.edgeCount} edges`);
      await runtime.close();
      return;
    }

    if (command === 'doctor') {
      const health = runtime.db.checkIntegrity();
      console.log(`MemoryLite Doctor`);
      console.log(`  Node.js:      ${process.version} (requires >=22.13)`);
      console.log(`  Config Path:  ${configPath} (${fs.existsSync(configPath) ? 'exists' : 'using defaults'})`);
      console.log(`  SQLite WAL:   ${health.ok ? 'OK' : 'FAILED'} (${runtime.db.dbPath}, ${health.dbSizeBytes} bytes)`);
      console.log(`  SQLite FTS5:  ${health.fts5 ? 'OK' : 'FAILED'}`);
      console.log(`  Embedder:     ${runtime.embedder.id} (${runtime.embedder.dimensions}d)`);
      console.log(`  Upstreams:    ${Object.keys(cfg.upstreams).length} configured`);
      if (!health.ok || !health.fts5) {
        process.exitCode = 1;
      }
      await runtime.close();
      return;
    }

    await runtime.close();
    throw new Error(`Unknown command "${command}". Run \`memorylite help\` for usage.`);
  } catch (err) {
    await runtime.close();
    throw err;
  }
}

main().catch((err) => {
  console.error(`MemoryLite Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
