import fs from 'node:fs';
import path from 'node:path';
import type { ProjectContext } from '../types.js';
import type { MemoryEngine } from '../memory/engine.js';
import { ensureDirSync } from '../config/paths.js';
import { redactSecrets, redactUnknown } from '../utils/redactor.js';

export type HookAgentTarget = 'claude-code' | 'cursor' | 'generic';

export interface ClaudeHooksConfig {
  hooks: {
    SessionStart: Array<{ hooks: Array<{ type: 'command'; command: string }> }>;
    PreCompact: Array<{ hooks: Array<{ type: 'command'; command: string }> }>;
  };
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildClaudeHooksSnippet(binCommand = 'memorylite'): ClaudeHooksConfig {
  const quotedBin = shellQuote(binCommand);
  return {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: 'command',
              command: `${quotedBin} hook session-start`,
            },
          ],
        },
      ],
      PreCompact: [
        {
          hooks: [
            {
              type: 'command',
              command: `${quotedBin} hook pre-compact`,
            },
          ],
        },
      ],
    },
  };
}

function collectHookCommands(entries: unknown[]): Set<string> {
  const commands = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const hooks = (entry as { hooks?: unknown }).hooks;
    if (!Array.isArray(hooks)) continue;
    for (const hook of hooks) {
      if (
        hook &&
        typeof hook === 'object' &&
        typeof (hook as { command?: unknown }).command === 'string'
      ) {
        commands.add((hook as { command: string }).command);
      }
    }
  }
  return commands;
}

function mergeHookGroups(
  existing: unknown,
  additions: Array<{ hooks: Array<{ type: 'command'; command: string }> }>
): unknown[] {
  const base = Array.isArray(existing) ? [...existing] : [];
  const commands = collectHookCommands(base);
  for (const group of additions) {
    const newHooks = group.hooks.filter((hook) => !commands.has(hook.command));
    if (newHooks.length === 0) continue;
    for (const hook of newHooks) commands.add(hook.command);
    base.push({ ...group, hooks: newHooks });
  }
  return base;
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
      const parsedExisting: unknown = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
      if (!parsedExisting || typeof parsedExisting !== 'object' || Array.isArray(parsedExisting)) {
        throw new Error(`Existing Claude settings at ${targetPath} must be a JSON object.`);
      }
      existing = parsedExisting as Record<string, unknown>;
    }

    const snippet = buildClaudeHooksSnippet(bin);
    const existingHooks =
      existing.hooks && typeof existing.hooks === 'object' && !Array.isArray(existing.hooks)
        ? (existing.hooks as Record<string, unknown>)
        : {};
    const mergedHooks = {
      ...existingHooks,
      SessionStart: mergeHookGroups(existingHooks.SessionStart, snippet.hooks.SessionStart),
      PreCompact: mergeHookGroups(existingHooks.PreCompact, snippet.hooks.PreCompact),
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
${shellQuote(bin)} hook session-start
`;
  fs.writeFileSync(scriptPath, script, { encoding: 'utf8', mode: 0o755 });
  return {
    writtenPath: scriptPath,
    description: `Generated portable anti-amnesia hook script for ${params.agent}.`,
  };
}

function sanitizeHookToolName(raw: unknown): string {
  if (typeof raw !== 'string') return 'external_tool';
  const redacted = redactSecrets(raw).text;
  const safe = redacted
    .trim()
    .replace(/[^a-zA-Z0-9_.:/-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return safe || 'external_tool';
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
        const parsed = redactUnknown(JSON.parse(raw)) as Record<string, unknown>;
        const summary =
          typeof parsed.summary === 'string'
            ? parsed.summary
            : typeof parsed.transcript_summary === 'string'
              ? parsed.transcript_summary
              : typeof parsed.reason === 'string'
                ? `Compaction reason: ${parsed.reason}`
                : JSON.stringify(parsed);
        note = redactSecrets(summary).text.slice(0, 600);
      } catch {
        note = redactSecrets(raw).text.slice(0, 600);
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

  // post-tool lightweight observation capture (recursively redact objects before serialization)
  const raw = params.stdinPayload?.trim();
  if (!raw) return '';
  let content = redactSecrets(raw).text.slice(0, 800);
  let toolName = 'external_tool';
  try {
    const parsedRaw = JSON.parse(raw) as Record<string, unknown>;
    if (parsedRaw && typeof parsedRaw === 'object') {
      toolName = sanitizeHookToolName(parsedRaw.tool_name);
      const safeParsed = redactUnknown(parsedRaw) as Record<string, unknown>;
      const rawOutput =
        typeof safeParsed.tool_response === 'string'
          ? safeParsed.tool_response
          : JSON.stringify(safeParsed.tool_response ?? safeParsed);
      const output = redactSecrets(rawOutput).text.slice(0, 600);
      content = `Hook observation from \`${toolName}\`: ${output}`;
    }
  } catch {
    // Keep redacted raw slice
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
