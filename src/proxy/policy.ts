import type { CatalogTool, PolicyAction, ProxyConfig, UpstreamServerConfig } from '../types.js';
import { matchGlob } from '../utils/text.js';
import { splitIdentifier } from '../utils/tokenizer.js';

export interface PolicyDecision {
  allowed: boolean;
  reason?: string;
}

const WRITE_VERBS = new Set([
  'create',
  'write',
  'update',
  'delete',
  'remove',
  'drop',
  'truncate',
  'destroy',
  'mutate',
  'patch',
  'put',
  'post',
  'exec',
  'execute',
  'run',
  'shell',
  'bash',
  'commit',
  'push',
  'merge',
  'deploy',
  'kill',
  'stop',
  'restart',
  'reset',
  'grant',
  'revoke',
  'modify',
  'edit',
  'insert',
  'upsert',
  'approve',
  'send',
  'eval',
  'spawn',
  'rm',
  'unlink',
  'rename',
  'set',
  'save',
  'clear',
  'purge',
  'install',
  'uninstall',
  'invoke',
  'apply',
  'migrate',
  'scale',
]);

const READ_VERBS = new Set([
  'get',
  'list',
  'read',
  'search',
  'find',
  'query',
  'describe',
  'inspect',
  'show',
  'view',
  'fetch',
  'check',
  'status',
  'stat',
  'count',
  'head',
  'tail',
  'diff',
  'log',
  'logs',
  'explain',
  'ping',
  'health',
]);

export function isToolReadOnly(tool: CatalogTool): boolean {
  const ann = tool.annotations;
  // 1. Explicit destructiveHint always wins
  if (ann && ann.destructiveHint === true) {
    return false;
  }

  // 2. Inspect camelCase/snake_case/dotted tokens: any mutating verb vetoes read-only
  const tokens = splitIdentifier(tool.toolName);
  for (const tok of tokens) {
    if (WRITE_VERBS.has(tok)) {
      return false;
    }
  }

  // 3. Respect explicit readOnlyHint only after passing destructive & write-verb checks
  if (ann && typeof ann.readOnlyHint === 'boolean') {
    return ann.readOnlyHint;
  }

  // 4. Otherwise require at least one explicit read verb
  return tokens.some((tok) => READ_VERBS.has(tok));
}

export function evaluateToolPolicy(
  tool: CatalogTool,
  proxyConfig: ProxyConfig,
  upstream?: UpstreamServerConfig
): PolicyDecision {
  for (const pattern of proxyConfig.denyPatterns) {
    if (
      matchGlob(pattern, tool.qualifiedName) ||
      matchGlob(pattern, tool.toolName) ||
      matchGlob(pattern, `${tool.serverId}:${tool.toolName}`)
    ) {
      return {
        allowed: false,
        reason: `Tool "${tool.qualifiedName}" is blocked by deny pattern "${pattern}".`,
      };
    }
  }

  const effectivePolicy: PolicyAction = upstream?.policy ?? proxyConfig.defaultPolicy;

  if (effectivePolicy === 'deny') {
    return {
      allowed: false,
      reason: `Server "${tool.serverId}" is configured with policy="deny".`,
    };
  }

  if (effectivePolicy === 'readonly' && !isToolReadOnly(tool)) {
    return {
      allowed: false,
      reason: `Tool "${tool.qualifiedName}" appears to be mutating/non-readonly and is blocked under policy="readonly".`,
    };
  }

  return { allowed: true };
}
