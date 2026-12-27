import { describe, expect, it } from 'vitest';
import {
  buildSafeFtsQuery,
  estimateTokens,
  extractSearchTerms,
  splitIdentifier,
  tokenizeForIndex,
} from '../src/utils/tokenizer.js';
import { redactSecrets, redactUnknown } from '../src/utils/redactor.js';
import {
  compactJsonSchema,
  extractEntitiesFromText,
  jaccardSimilarity,
  matchGlob,
  parseTimeExpression,
} from '../src/utils/text.js';
import { isToolReadOnly } from '../src/proxy/policy.js';
import type { CatalogTool } from '../src/types.js';

describe('Tokenizer & Code/CJK Search Preprocessing', () => {
  it('splits camelCase, PascalCase, snake_case, and dotted identifiers', () => {
    const parts = splitIdentifier('getUserAuthToken');
    expect(parts).toContain('getuserauthtoken');
    expect(parts).toContain('user');
    expect(parts).toContain('auth');
    expect(parts).toContain('token');

    const snake = splitIdentifier('order_payment_id');
    expect(snake).toContain('order');
    expect(snake).toContain('payment');
  });

  it('indexes both Chinese bigrams and English code symbols', () => {
    const indexed = tokenizeForIndex('修复 RedisConnectionPool 超时导致的缓存雪崩问题');
    expect(indexed).toContain('redis');
    expect(indexed).toContain('connection');
    expect(indexed).toContain('pool');
    expect(indexed).toContain('缓存');
    expect(indexed).toContain('雪崩');
    expect(indexed).toContain('超时');
  });

  it('builds safe FTS5 queries even with hostile punctuation', () => {
    const q = buildSafeFtsQuery('foo:bar "unclosed (parens) OR NOT * ^ $ @!');
    expect(q).not.toBeNull();
    expect(q).not.toContain('(');
    expect(q).not.toContain(')');
    expect(q).toContain('"foo"*');
    expect(q).toContain('"bar"*');
  });

  it('estimates reasonable tokens for ASCII, JSON, and CJK', () => {
    const en = estimateTokens('Hello world this is a standard MCP tool description.');
    const zh = estimateTokens('这是一个本地优先的智能体记忆代理系统');
    expect(en).toBeGreaterThan(6);
    expect(en).toBeLessThan(25);
    expect(zh).toBeGreaterThan(10);
    expect(zh).toBeLessThan(25);
    expect(extractSearchTerms('修复 getUserById 的缓存问题').length).toBeGreaterThan(3);
  });
});

describe('Secret Redactor', () => {
  it('redacts API keys, GitHub tokens, JWTs, DB passwords, and Private Keys', () => {
    const sample = [
      'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      'token: ghp_1234567890abcdefghijklmnopqrstuvwx',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue12345',
      'postgres://admin:SuperSecretPass!@db.internal:5432/app',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAn...\n-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const res = redactSecrets(sample);
    expect(res.redactedCount).toBeGreaterThanOrEqual(5);
    expect(res.text).not.toContain('sk-proj-');
    expect(res.text).not.toContain('ghp_123456');
    expect(res.text).not.toContain('SuperSecretPass!');
    expect(res.text).not.toContain('MIIEowIBAAKCAQEAn');
    expect(res.text).toContain('[REDACTED:PRIVATE_KEY]');
    expect(res.text).toContain('[REDACTED:PASSWORD]');
  });

  it('redacts sensitive fields recursively in argument objects', () => {
    const safe = redactUnknown({
      query: 'SELECT 1',
      apiKey: 'my-secret-value',
      nested: { password: 'p1', note: 'Bearer abcdefghijklmnop' },
    }) as Record<string, unknown>;

    expect(safe.query).toBe('SELECT 1');
    expect(safe.apiKey).toBe('[REDACTED:FIELD]');
    expect((safe.nested as Record<string, unknown>).password).toBe('[REDACTED:FIELD]');
  });

  it('redacts JSON credentials, userless Redis URIs, URL query tokens, and truncated PEM keys', () => {
    const sample = [
      '{"api_key": "json_secret_value_123456", "authorization": "Bearer jsonBearerSecret98765"}',
      'redis://:Sup3rRedisPass@127.0.0.1:6379/0',
      'https://example.com/callback?token=querySecretToken12345&state=ok',
      '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIPfakefakefakefakefakefakefake',
    ].join('\n');

    const res = redactSecrets(sample);
    expect(res.text).not.toContain('json_secret_value_123456');
    expect(res.text).not.toContain('jsonBearerSecret98765');
    expect(res.text).not.toContain('Sup3rRedisPass');
    expect(res.text).not.toContain('querySecretToken12345');
    expect(res.text).not.toContain('MHcCAQEEIPfakefake');
    expect(res.text).toContain('[REDACTED:PASSWORD]');
    expect(res.text).toContain('[REDACTED:QUERY_SECRET]');
    expect(res.text).toContain('[REDACTED:PRIVATE_KEY]');
  });
});

describe('Text, Schema Compaction & Entity Extraction', () => {
  it('compacts verbose JSON schemas while preserving property types and required fields', () => {
    const raw = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      examples: [{ id: '123' }],
      properties: {
        id: {
          type: 'string',
          description: 'A'.repeat(260),
        },
      },
      required: ['id'],
    };
    const compacted = compactJsonSchema(raw);
    expect(compacted.$schema).toBeUndefined();
    expect(compacted.examples).toBeUndefined();
    expect(compacted.required).toEqual(['id']);
    const idDesc = ((compacted.properties as Record<string, Record<string, string>>).id?.description) ?? '';
    expect(idDesc.length).toBeLessThanOrEqual(140);
    expect(estimateTokens(compacted)).toBeLessThan(estimateTokens(raw));
  });

  it('extracts files, errors, tools, and code symbols deterministically', () => {
    const entities = extractEntitiesFromText(
      'Fixed TypeError in src/auth/tokenService.ts caused by `refreshJwtToken` via github__create_issue'
    );
    const names = entities.map((e) => e.name);
    expect(names).toContain('src/auth/tokenService.ts');
    expect(names).toContain('TypeError');
    expect(names).toContain('refreshJwtToken');
    expect(names).toContain('github__create_issue');
  });

  it('computes Jaccard similarity and relative time expressions', () => {
    expect(jaccardSimilarity('use sqlite wal mode', 'use sqlite wal mode for concurrency')).toBeGreaterThan(0.5);
    const now = 1_700_000_000_000;
    expect(parseTimeExpression('7d', now)).toBe(now - 7 * 24 * 3600 * 1000);
    expect(parseTimeExpression('+14d', now)).toBe(now + 14 * 24 * 3600 * 1000);
  });

  it('parses unsigned relative durations into the future and rejects bare short numbers', () => {
    const now = 1_700_000_000_000;
    expect(parseTimeExpression('14d', now, 'future')).toBe(now + 14 * 24 * 3600 * 1000);
    expect(parseTimeExpression('42', now, 'future')).toBeNull();
  });

  it('matches globs across newlines without backtracking stalls', () => {
    expect(matchGlob('*token*', 'line one\nmy token value\nline three')).toBe(true);
    expect(matchGlob('a?c', 'a\nc')).toBe(true);
    const start = Date.now();
    expect(matchGlob('*a*a*a*a*a*a*a*b', 'a'.repeat(4000))).toBe(false);
    expect(Date.now() - start).toBeLessThan(250);
  });

  it('treats destructive or write-verb tools as non-read-only even with readOnlyHint', () => {
    const makeTool = (toolName: string, annotations?: Record<string, unknown>): CatalogTool => ({
      qualifiedName: `srv__${toolName}`,
      serverId: 'srv',
      toolName,
      description: '',
      inputSchema: {},
      compactSchema: {},
      annotations,
      rawTokens: 0,
      compactTokens: 0,
      tags: [],
      invokeCount: 0,
      lastInvokedAt: null,
      updatedAt: 0,
    });

    expect(
      isToolReadOnly(makeTool('read_data', { readOnlyHint: true, destructiveHint: true }))
    ).toBe(false);
    expect(isToolReadOnly(makeTool('get_or_set', { readOnlyHint: true }))).toBe(false);
    expect(isToolReadOnly(makeTool('deleteUser', { readOnlyHint: true }))).toBe(false);
    expect(isToolReadOnly(makeTool('get_status', { readOnlyHint: true }))).toBe(true);
  });
});
