import { createHash } from 'node:crypto';
import type { GraphEntity, MemoryKind, MemoryScope } from '../types.js';
import { extractSearchTerms } from './tokenizer.js';

export const VALID_MEMORY_KINDS: ReadonlySet<MemoryKind> = new Set<MemoryKind>([
  'decision',
  'gotcha',
  'fact',
  'procedure',
  'episode',
  'preference',
  'task',
  'observation',
  'artifact',
  'checkpoint',
]);

export const VALID_MEMORY_SCOPES: ReadonlySet<MemoryScope> = new Set<MemoryScope>([
  'project',
  'branch',
  'global',
]);

export function assertValidMemoryKind(kind: unknown, fallback: MemoryKind = 'fact'): MemoryKind {
  if (kind === undefined || kind === null || kind === '') return fallback;
  if (typeof kind === 'string' && VALID_MEMORY_KINDS.has(kind as MemoryKind)) {
    return kind as MemoryKind;
  }
  throw new Error(`Invalid memory kind: "${String(kind)}"`);
}

export function assertValidMemoryScope(scope: unknown, fallback: MemoryScope = 'project'): MemoryScope {
  if (scope === undefined || scope === null || scope === '') return fallback;
  if (typeof scope === 'string' && VALID_MEMORY_SCOPES.has(scope as MemoryScope)) {
    return scope as MemoryScope;
  }
  throw new Error(`Invalid memory scope: "${String(scope)}"`);
}

export function sanitizePathSegment(segment: string, fallback = 'item'): string {
  const cleaned = segment
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.+/g, '.')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 64);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function normalizeTextForHash(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function jaccardSimilarity(a: string, b: string): number {
  const setA = new Set(extractSearchTerms(a));
  const setB = new Set(extractSearchTerms(b));
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function deriveTitle(content: string, maxLen = 84): string {
  const firstLine = content
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim())
    .find((line) => line.length > 0);
  const raw = firstLine ?? content.trim();
  if (raw.length <= maxLen) return raw || 'Untitled memory';
  return `${raw.slice(0, maxLen - 1).trimEnd()}…`;
}

export function deriveSummary(content: string, maxLen = 220): string {
  const collapsed = content.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

export interface ExtractedEntity {
  name: string;
  entityType: GraphEntity['entityType'];
}

const FILE_PATH_REGEX =
  /\b(?:[\w@.-]+\/)+[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|sql|json|yaml|yml|toml|md|sh|css|html|vue|svelte|env)\b/g;
const ERROR_CODE_REGEX =
  /\b(?:ERR_[A-Z0-9_]+|E[A-Z]{3,12}|HTTP\s?[45]\d\d|[A-Z][a-zA-Z]+Error|[A-Z][a-zA-Z]+Exception)\b/g;
const BACKTICK_SYMBOL_REGEX = /`([A-Za-z_][A-Za-z0-9_.:/-]{2,64})`/g;
const TOOL_QUALIFIED_REGEX = /\b([a-z0-9_-]{2,32}__[a-zA-Z0-9_.-]{2,64})\b/g;

const ENTITY_PRIORITY: Record<GraphEntity['entityType'], number> = {
  file: 5,
  symbol: 4,
  error: 4,
  tool: 3,
  package: 2,
  concept: 1,
};

/**
 * Deterministic zero-LLM entity extractor tuned for AI coding agent artifacts.
 */
export function extractEntitiesFromText(
  text: string,
  explicitEntities: string[] = [],
  sourceTool?: string
): ExtractedEntity[] {
  const map = new Map<string, ExtractedEntity>();

  const add = (name: string, entityType: GraphEntity['entityType']) => {
    const cleaned = name.trim().replace(/^['"`]+|['"`]+$/g, '');
    if (cleaned.length < 2 || cleaned.length > 80) return;
    const key = `${entityType}:${cleaned.toLowerCase()}`;
    if (!map.has(key)) {
      map.set(key, { name: cleaned, entityType });
    }
  };

  if (sourceTool) {
    add(sourceTool, 'tool');
  }

  for (const explicit of explicitEntities) {
    FILE_PATH_REGEX.lastIndex = 0;
    if (FILE_PATH_REGEX.test(explicit)) {
      add(explicit, 'file');
    } else if (explicit.includes('__')) {
      add(explicit, 'tool');
    } else {
      add(explicit, 'concept');
    }
    FILE_PATH_REGEX.lastIndex = 0;
  }

  for (const m of text.matchAll(FILE_PATH_REGEX)) {
    add(m[0], 'file');
  }
  for (const m of text.matchAll(ERROR_CODE_REGEX)) {
    add(m[0], 'error');
  }
  for (const m of text.matchAll(TOOL_QUALIFIED_REGEX)) {
    add(m[1]!, 'tool');
  }
  for (const m of text.matchAll(BACKTICK_SYMBOL_REGEX)) {
    const sym = m[1]!;
    if (sym.includes('/')) {
      add(sym, 'file');
    } else if (sym.includes('__')) {
      add(sym, 'tool');
    } else {
      add(sym, 'symbol');
    }
  }

  return Array.from(map.values())
    .sort((a, b) => ENTITY_PRIORITY[b.entityType] - ENTITY_PRIORITY[a.entityType])
    .slice(0, 20);
}

/**
 * Compact an MCP tool's JSON Schema without breaking validation semantics.
 */
export function compactJsonSchema(schema: unknown, depth = 0): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  if (depth > 8) {
    return { type: 'object' };
  }

  const input = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(input)) {
    if (key === '$schema' || key === '$id' || key === 'examples' || key === 'additionalMetadata') {
      continue;
    }
    if (key === 'description' && typeof val === 'string') {
      const compact = val.replace(/\s+/g, ' ').trim();
      out[key] = compact.length > 140 ? `${compact.slice(0, 137)}...` : compact;
      continue;
    }
    if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(val as Record<string, unknown>)) {
        props[propName] = compactJsonSchema(propSchema, depth + 1);
      }
      out[key] = props;
      continue;
    }
    if ((key === 'items' || key === 'additionalProperties') && val && typeof val === 'object' && !Array.isArray(val)) {
      out[key] = compactJsonSchema(val, depth + 1);
      continue;
    }
    if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(val)) {
      out[key] = val.map((branch) =>
        branch && typeof branch === 'object' ? compactJsonSchema(branch, depth + 1) : branch
      );
      continue;
    }
    out[key] = val;
  }

  return out;
}

/**
 * Linear-time, ReDoS-free wildcard matcher supporting '*' (including newlines) and '?' (case-insensitive).
 */
export function matchGlob(pattern: string, value: string): boolean {
  const p = pattern.toLowerCase();
  const s = value.toLowerCase();
  let pi = 0;
  let si = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (si < s.length) {
    if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) {
      pi++;
      si++;
    } else if (pi < p.length && p[pi] === '*') {
      starIdx = pi;
      matchIdx = si;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      si = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === '*') {
    pi++;
  }
  return pi === p.length;
}

/**
 * Parse ISO timestamps or relative durations like "7d", "+14d", "24h", "30m", "yesterday", "last week".
 * `defaultDirection` controls unsigned relative durations: 'past' for `since`, 'future' for `validUntil`.
 */
export function parseTimeExpression(
  input: number | string | null | undefined,
  now = Date.now(),
  defaultDirection: 'past' | 'future' = 'past'
): number | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number' && Number.isFinite(input)) return input;
  const raw = String(input).trim().toLowerCase();
  if (!raw) return null;

  if (raw === 'today') return now - 24 * 3600 * 1000;
  if (raw === 'yesterday') return now - 48 * 3600 * 1000;
  if (raw === 'last week' || raw === 'week') return now - 7 * 24 * 3600 * 1000;
  if (raw === 'last month' || raw === 'month') return now - 30 * 24 * 3600 * 1000;

  const relMatch = raw.match(/^([+-]?)(\d+)\s*(m|min|h|hr|d|day|w|week)s?$/);
  if (relMatch) {
    const signStr = relMatch[1];
    const sign =
      signStr === '+' ? 1 : signStr === '-' ? -1 : defaultDirection === 'future' ? 1 : -1;
    const amount = Number(relMatch[2]);
    const unit = relMatch[3]!;
    const mult =
      unit.startsWith('m')
        ? 60 * 1000
        : unit.startsWith('h')
          ? 3600 * 1000
          : unit.startsWith('d')
            ? 24 * 3600 * 1000
            : 7 * 24 * 3600 * 1000;
    return now + sign * amount * mult;
  }

  // Reject bare short integers like "1" or "42" that Date.parse weirdly turns into year 2001
  if (/^\d{1,8}$/.test(raw)) {
    return null;
  }

  const parsed = Date.parse(String(input));
  return Number.isNaN(parsed) ? null : parsed;
}
