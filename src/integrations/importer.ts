import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { MemoryLiteConfig, UpstreamServerConfig } from '../types.js';
import { upsertUpstream, writePrivateFileAtomic } from '../config/store.js';

export type SupportedClientId =
  | 'claude-code'
  | 'claude-desktop'
  | 'cursor'
  | 'windsurf'
  | 'antigravity'
  | 'custom';

export interface DiscoveredClientConfig {
  client: SupportedClientId;
  filePath: string;
  serverCount: number;
  serverIds: string[];
}

export interface ImportResult {
  client: SupportedClientId;
  sourceFile: string;
  importedIds: string[];
  skippedIds: string[];
  backupFile?: string;
  rewrittenClientConfig: boolean;
  config: MemoryLiteConfig;
}

export function getCandidateClientPaths(homeDir = os.homedir()): Array<{
  client: SupportedClientId;
  filePath: string;
}> {
  return [
    { client: 'claude-code', filePath: path.join(homeDir, '.claude.json') },
    { client: 'cursor', filePath: path.join(homeDir, '.cursor', 'mcp.json') },
    {
      client: 'windsurf',
      filePath: path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'),
    },
    {
      client: 'claude-desktop',
      filePath: path.join(
        homeDir,
        'Library',
        'Application Support',
        'Claude',
        'claude_desktop_config.json'
      ),
    },
    {
      client: 'antigravity',
      filePath: path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
    },
  ];
}

function extractMcpServersMap(parsed: unknown): Record<string, Record<string, unknown>> | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;
  const raw = obj.mcpServers ?? obj.mcp_servers ?? obj.servers;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as Record<string, Record<string, unknown>>;
}

export function discoverLocalClientConfigs(homeDir = os.homedir()): DiscoveredClientConfig[] {
  const found: DiscoveredClientConfig[] = [];
  for (const candidate of getCandidateClientPaths(homeDir)) {
    if (!fs.existsSync(candidate.filePath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate.filePath, 'utf8'));
      const servers = extractMcpServersMap(parsed);
      if (!servers) continue;
      const serverIds = Object.keys(servers).filter((id) => id.toLowerCase() !== 'memorylite');
      found.push({
        client: candidate.client,
        filePath: candidate.filePath,
        serverCount: serverIds.length,
        serverIds,
      });
    } catch {
      // Ignore unreadable or non-JSON files
    }
  }
  return found;
}

export function convertEntryToUpstream(
  id: string,
  entry: Record<string, unknown>
): UpstreamServerConfig | null {
  if (id.toLowerCase() === 'memorylite') return null;
  if (entry.disabled === true || entry.enabled === false) return null;

  const url =
    typeof entry.url === 'string'
      ? entry.url
      : typeof entry.serverUrl === 'string'
        ? entry.serverUrl
        : undefined;

  if (url) {
    return {
      id,
      transport: 'http',
      url,
      headers:
        entry.headers && typeof entry.headers === 'object'
          ? (entry.headers as Record<string, string>)
          : undefined,
      enabled: true,
    };
  }

  if (typeof entry.command === 'string' && entry.command.trim()) {
    return {
      id,
      transport: 'stdio',
      command: entry.command,
      args: Array.isArray(entry.args) ? entry.args.map(String) : [],
      env:
        entry.env && typeof entry.env === 'object'
          ? (entry.env as Record<string, string>)
          : undefined,
      cwd: typeof entry.cwd === 'string' ? entry.cwd : undefined,
      enabled: true,
    };
  }

  return null;
}

/**
 * Import upstream MCP servers from an existing AI coding agent config file.
 * If `rewriteClient=true`, backs up the original client file and replaces its
 * `mcpServers` map with a single `memorylite` proxy entry.
 */
export function importFromClientFile(params: {
  config: MemoryLiteConfig;
  filePath: string;
  client?: SupportedClientId;
  rewriteClient?: boolean;
  memoryLiteCommand?: string;
  memoryLiteArgs?: string[];
}): ImportResult {
  const rawContent = fs.readFileSync(params.filePath, 'utf8');
  const parsed = JSON.parse(rawContent) as Record<string, unknown>;
  const servers = extractMcpServersMap(parsed);

  if (!servers) {
    throw new Error(`No "mcpServers" object found in ${params.filePath}`);
  }

  let nextConfig = params.config;
  const importedIds: string[] = [];
  const skippedIds: string[] = [];

  for (const [id, entry] of Object.entries(servers)) {
    const converted = convertEntryToUpstream(id, entry);
    if (!converted) {
      skippedIds.push(id);
      continue;
    }
    nextConfig = upsertUpstream(nextConfig, converted);
    importedIds.push(id);
  }

  let backupFile: string | undefined;
  let rewritten = false;

  if (params.rewriteClient && importedIds.length > 0) {
    backupFile = `${params.filePath}.memorylite-backup-${Date.now()}-${randomBytes(4).toString('hex')}.json`;
    writePrivateFileAtomic(backupFile, rawContent);

    let originalMode: number | undefined;
    try {
      originalMode = fs.statSync(params.filePath).mode & 0o777;
    } catch {
      originalMode = undefined;
    }

    const key =
      'mcpServers' in parsed
        ? 'mcpServers'
        : 'mcp_servers' in parsed
          ? 'mcp_servers'
          : 'servers';

    const updatedClientJson: Record<string, unknown> = {
      ...parsed,
      [key]: {
        memorylite: {
          command: params.memoryLiteCommand ?? 'npx',
          args: params.memoryLiteArgs ?? ['-y', 'memorylite', 'serve'],
        },
      },
    };
    writePrivateFileAtomic(params.filePath, `${JSON.stringify(updatedClientJson, null, 2)}\n`);
    if (originalMode !== undefined) {
      fs.chmodSync(params.filePath, originalMode);
    }
    rewritten = true;
  }

  return {
    client: params.client ?? 'custom',
    sourceFile: params.filePath,
    importedIds,
    skippedIds,
    backupFile,
    rewrittenClientConfig: rewritten,
    config: nextConfig,
  };
}

export function generateClientSnippet(command = 'memorylite', args: string[] = ['serve']): string {
  return JSON.stringify(
    {
      mcpServers: {
        memorylite: {
          command,
          args,
        },
      },
    },
    null,
    2
  );
}
