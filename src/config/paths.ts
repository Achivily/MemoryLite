import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProjectContext } from '../types.js';

export function getMemoryLiteHome(): string {
  const override = process.env.MEMORYLITE_HOME?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.memorylite');
}

export function getDefaultConfigPath(): string {
  const override = process.env.MEMORYLITE_CONFIG?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(getMemoryLiteHome(), 'config.json');
}

export function getDefaultDbPath(): string {
  const override = process.env.MEMORYLITE_DB?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(getMemoryLiteHome(), 'memorylite.db');
}

export function ensureDirSync(dirPath: string, mode = 0o700): void {
  fs.mkdirSync(dirPath, { recursive: true, mode });
}

function runGit(cwd: string, args: string[]): string | null {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function detectProjectContext(cwd: string = process.cwd()): ProjectContext {
  const resolvedCwd = path.resolve(cwd);
  const envProject = process.env.MEMORYLITE_PROJECT?.trim();
  const gitRoot = runGit(resolvedCwd, ['rev-parse', '--show-toplevel']);
  const rootPath = gitRoot ? path.resolve(gitRoot) : resolvedCwd;
  const branch = runGit(rootPath, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? 'default';
  const baseName = path.basename(rootPath) || 'workspace';

  if (envProject) {
    return {
      projectId: envProject,
      projectName: envProject,
      rootPath,
      branch,
    };
  }

  // Only fold case on case-insensitive OS defaults; preserve exact case on Linux
  const canonicalRoot =
    process.platform === 'win32' || process.platform === 'darwin'
      ? rootPath.toLowerCase()
      : rootPath;
  const shortHash = createHash('sha256').update(canonicalRoot).digest('hex').slice(0, 8);
  const slug =
    baseName
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'proj';

  return {
    projectId: `${slug}-${shortHash}`,
    projectName: baseName,
    rootPath,
    branch,
  };
}
