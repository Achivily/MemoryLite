import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MemoryLiteConfig, UpstreamServerConfig } from '../types.js';
import { ensureDirSync, getDefaultConfigPath, getDefaultDbPath } from './paths.js';

const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_UPSTREAM_ID_REGEX = /^[a-zA-Z0-9_.-]{1,64}$/;

export function assertValidUpstreamId(id: string): void {
  if (
    !id ||
    FORBIDDEN_IDS.has(id) ||
    id.includes('__') ||
    !VALID_UPSTREAM_ID_REGEX.test(id)
  ) {
    throw new Error(
      `Invalid upstream server ID "${id}". Use 1-64 alphanumeric/._- characters without "__".`
    );
  }
}

export function createDefaultConfig(): MemoryLiteConfig {
  return {
    version: 1,
    dbPath: getDefaultDbPath(),
    embedding: {
      provider: 'local-hash',
      dimensions: 512,
      timeoutMs: 8000,
    },
    proxy: {
      mode: 'meta',
      maxOutputTokens: 1200,
      autoCapture: true,
      autoRecall: true,
      autoRecallMaxTokens: 180,
      defaultIdleTimeoutMs: 5 * 60 * 1000,
      defaultCallTimeoutMs: 60 * 1000,
      defaultPolicy: 'allow',
      denyPatterns: [],
      pinnedTools: [],
    },
    memory: {
      defaultScope: 'project',
      redactSecrets: true,
      dedupThreshold: 0.86,
      defaultRecallMaxTokens: 1500,
    },
    upstreams: {},
  };
}

export function expandEnvVars(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/gi, (_match, key: string, fallback?: string) => {
    const found = env[key];
    if (found !== undefined && found !== '') {
      return found;
    }
    return fallback ?? '';
  });
}

export function expandEnvRecord(
  record?: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env
): Record<string, string> | undefined {
  if (!record) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    if (FORBIDDEN_IDS.has(k)) continue;
    out[k] = expandEnvVars(v, env);
  }
  return out;
}

export function normalizeConfig(raw: Partial<MemoryLiteConfig> | undefined): MemoryLiteConfig {
  const defaults = createDefaultConfig();
  const upstreams: Record<string, UpstreamServerConfig> = {};

  if (raw?.upstreams && typeof raw.upstreams === 'object' && !Array.isArray(raw.upstreams)) {
    for (const [id, entry] of Object.entries(raw.upstreams)) {
      if (!entry || typeof entry !== 'object') continue;
      if (FORBIDDEN_IDS.has(id) || id.includes('__') || !VALID_UPSTREAM_ID_REGEX.test(id)) {
        continue;
      }
      const transport = entry.transport ?? (entry.url ? 'http' : 'stdio');
      upstreams[id] = {
        ...entry,
        id,
        transport,
        enabled: entry.enabled !== false,
      };
    }
  }

  return {
    version: 1,
    dbPath: raw?.dbPath ? expandEnvVars(raw.dbPath) : defaults.dbPath,
    embedding: {
      ...defaults.embedding,
      ...(raw?.embedding ?? {}),
    },
    proxy: {
      ...defaults.proxy,
      ...(raw?.proxy ?? {}),
      denyPatterns: Array.isArray(raw?.proxy?.denyPatterns)
        ? raw.proxy.denyPatterns
        : defaults.proxy.denyPatterns,
      pinnedTools: Array.isArray(raw?.proxy?.pinnedTools)
        ? raw.proxy.pinnedTools
        : defaults.proxy.pinnedTools,
    },
    memory: {
      ...defaults.memory,
      ...(raw?.memory ?? {}),
    },
    upstreams,
  };
}

export function loadConfig(configPath: string = getDefaultConfigPath()): MemoryLiteConfig {
  if (!fs.existsSync(configPath)) {
    return createDefaultConfig();
  }
  const content = fs.readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(content) as Partial<MemoryLiteConfig>;
  return normalizeConfig(parsed);
}

/**
 * Atomically write file with owner-only permissions (0600) to protect upstream credentials/env vars.
 */
export function writePrivateFileAtomic(filePath: string, content: string): void {
  ensureDirSync(path.dirname(filePath), 0o700);
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  fs.renameSync(tmpPath, filePath);
}

export function saveConfig(
  config: MemoryLiteConfig,
  configPath: string = getDefaultConfigPath()
): string {
  const normalized = normalizeConfig(config);
  writePrivateFileAtomic(configPath, `${JSON.stringify(normalized, null, 2)}\n`);
  return configPath;
}

export function upsertUpstream(
  config: MemoryLiteConfig,
  server: UpstreamServerConfig
): MemoryLiteConfig {
  assertValidUpstreamId(server.id);
  return {
    ...config,
    upstreams: {
      ...config.upstreams,
      [server.id]: {
        ...server,
        enabled: server.enabled !== false,
      },
    },
  };
}

export function removeUpstream(config: MemoryLiteConfig, id: string): MemoryLiteConfig {
  const next = { ...config.upstreams };
  delete next[id];
  return {
    ...config,
    upstreams: next,
  };
}
