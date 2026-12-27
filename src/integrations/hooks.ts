import fs from 'node:fs';
import path from 'node:path';
import type { ProjectContext } from '../types.js';
import type { MemoryEngine } from '../memory/engine.js';
import { ensureDirSync } from '../config/paths.js';

export type HookAgentTarget = 'claude-code' | 'cursor' | 'generic';

export interface ClaudeHooksConfig {
  hooks: {
    SessionStart: Array<{ hooks: Array<{ type: 'command'; command: string }> }>;
    PreCompact: Array<{ hooks: Array<{ type: 'command'; command: string }> }>;
  };
}

export function buildClaudeHooksSnippet(binCommand = 'memorylite'): ClaudeHooksConfig {
  return {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: 'command',
              command: `${binCommand} hook session-start`,
            },
          ],
        },
      ],
      PreCompact: [
        {
          hooks: [
            {
              type: 'command',
              command: `${binCommand} hook pre-compact`,
            },
          ],
        },
      ],
    },
  };
}

/**
 * Install anti-amnesia hooks for Claude Code (`.claude/settings.local.json`) or generic shell helpers.
 */
export function installProjectHooks(params: {
  projectRoot: string;
  agent: HookAgentTarget;
  binCommand?: string;
}): { writtenPath: string; description: string } {
  const bin = params.binCommand ?? 'memorylite';

  if (params.agent === 'claude-code') {
    const targetPath = path.join(params.projectRoot, '.claude', 'settings.local.json');
    ensureDirSync(path.dirname(targetPath));

    let existing: Record<string, unknown> = {};
    if (fs.existsSync(targetPath)) {
      try {
        existing = JSON.parse(fs.readFileSync(targetPath, 'utf8')) as Record<string, unknown>;
      } catch {
        existing = {};
      }
    }

    const snippet = buildClaudeHooksSnippet(bin);
    const mergedHooks = {
      ...((existing.hooks as Record<string, unknown>) ?? {}),
      ...snippet.hooks,
    };

    const next = {
      ...existing,
      hooks: mergedHooks,
    };

    fs.writeFileSync(targetPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return {
      writtenPath: targetPath,
      description: 'Installed SessionStart (brief injection) and PreCompact (auto-checkpoint) hooks for Claude Code.',
    };
  }

  const hooksDir = path.join(params.projectRoot, '.memorylite', 'hooks');
  ensureDirSync(hooksDir);
  const scriptPath = path.join(hooksDir, 'session-brief.sh');
  const script = `#!/usr/bin/env bash
set -euo pipefail
# Inject ultra-compact MemoryLite project brief (<400 tokens) into any coding agent session.
${bin} hook session-start
`;
  fs.writeFileSync(scriptPath, script, { encoding: 'utf8', mode: 0o755 });
  return {
    writtenPath: scriptPath,
    description: `Generated portable anti-amnesia hook script for ${params.agent}.`,
  };
}

/**
 * Runtime handler invoked by lifecycle hooks (`memorylite hook <event>`).
 */
export async function handleHookEvent(params: {
  event: 'session-start' | 'pre-compact' | 'post-tool';
  memory: MemoryEngine;
  project: ProjectContext;
  stdinPayload?: string;
}): Promise<string> {
  if (params.event === 'session-start') {
    const brief = await params.memory.buildSessionBrief(params.project, 380);
    return brief.markdown;
  }

  if (params.event === 'pre-compact') {
    const raw = params.stdinPayload?.trim() ?? '';
    let note = 'Automatic pre-compaction context checkpoint triggered by coding agent hook.';
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const summary =
          typeof parsed.summary === 'string'
            ? parsed.summary
            : typeof parsed.transcript_summary === 'string'
              ? parsed.transcript_summary
              : typeof parsed.reason === 'string'
                ? `Compaction reason: ${parsed.reason}`
                : raw.slice(0, 600);
        note = summary;
      } catch {
        note = raw.slice(0, 600);
      }
    }

    const saved = await params.memory.remember({
      kind: 'checkpoint',
      scope: 'branch',
      projectId: params.project.projectId,
      branch: params.project.branch,
      title: `Pre-compaction snapshot (${params.project.branch})`,
      content: note,
      tags: ['checkpoint', 'pre-compact', params.project.branch],
      source: 'lifecycle_hook',
      importance: 0.85,
      skipDedup: true,
    });
    return `Saved pre-compaction checkpoint ${saved.memory.id}.`;
  }

  // post-tool lightweight observation capture
  const raw = params.stdinPayload?.trim();
  if (!raw) return '';
  let content = raw.slice(0, 800);
  let toolName = 'external_tool';
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.tool_name === 'string') toolName = parsed.tool_name;
    const output =
      typeof parsed.tool_response === 'string'
        ? parsed.tool_response
        : JSON.stringify(parsed.tool_response ?? parsed).slice(0, 600);
    content = `Hook observation from \`${toolName}\`: ${output}`;
  } catch {
    // Keep raw slice
  }

  const saved = await params.memory.remember({
    kind: 'observation',
    scope: 'project',
    projectId: params.project.projectId,
    branch: params.project.branch,
    title: `Hook capture: ${toolName}`,
    content,
    source: 'lifecycle_hook',
    sourceTool: toolName,
    tags: ['hook-capture', toolName],
  });
  return `Captured ${saved.memory.id}`;
}
