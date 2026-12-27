/**
 * Local-first secret & credential redactor.
 * Ensures MemoryLite never persists API keys, private keys, JWTs, or database passwords into SQLite.
 */

interface RedactionRule {
  name: string;
  pattern: RegExp;
  replacement: string;
}

const REDACTION_RULES: RedactionRule[] = [
  {
    name: 'private_key',
    // Bounded length prevents catastrophic O(n^2) backtracking on unclosed headers
    pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,16384}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g,
    replacement: '[REDACTED:PRIVATE_KEY]',
  },
  {
    name: 'truncated_private_key',
    // Fallback for truncated PEM blocks missing an END footer
    pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[A-Za-z0-9+/=\s]{16,4096}/g,
    replacement: '[REDACTED:PRIVATE_KEY]',
  },
  {
    name: 'openai_anthropic_key',
    pattern: /(?<![A-Za-z0-9])(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g,
    replacement: '[REDACTED:API_KEY]',
  },
  {
    name: 'github_token',
    pattern: /(?<![A-Za-z0-9])(gh[pousr]_[A-Za-z0-9_]{24,}|github_pat_[A-Za-z0-9_]{24,})(?![A-Za-z0-9_])/g,
    replacement: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    name: 'aws_access_key',
    pattern: /(?<![A-Za-z0-9])(AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16})(?![A-Za-z0-9])/g,
    replacement: '[REDACTED:AWS_ACCESS_KEY]',
  },
  {
    name: 'slack_token',
    pattern: /(?<![A-Za-z0-9])(xox[baprs]-[A-Za-z0-9-]{16,})(?![A-Za-z0-9-])/g,
    replacement: '[REDACTED:SLACK_TOKEN]',
  },
  {
    name: 'google_api_key',
    pattern: /(?<![A-Za-z0-9])(AIza[0-9A-Za-z_-]{35})(?![A-Za-z0-9_-])/g,
    replacement: '[REDACTED:GOOGLE_API_KEY]',
  },
  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED:JWT]',
  },
  {
    name: 'auth_header',
    // Matches both plain header lines and JSON `"authorization": "Bearer ..."` / Basic / Token
    pattern: /(["']?Authorization["']?\s*[:=]\s*["']?(?:Bearer|Basic|Token)\s+)([^\s"',;}]{8,})/gi,
    replacement: '$1[REDACTED:AUTH_TOKEN]',
  },
  {
    name: 'uri_password',
    // Supports user:pass@host AND userless :pass@host (e.g. redis://:secret@127.0.0.1:6379)
    pattern: /\b((?:postgres|postgresql|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?):\/\/[^:\s/@]*:)([^@\s/]+)(@)/gi,
    replacement: '$1[REDACTED:PASSWORD]$3',
  },
  {
    name: 'url_query_secret',
    pattern: /([?&](?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|sig|signature)=)([^&#\s"']{6,})/gi,
    replacement: '$1[REDACTED:QUERY_SECRET]',
  },
  {
    name: 'secret_assignment',
    // Matches env assignments AND JSON keys (`"api_key": "..."`, `"AWS_SECRET_ACCESS_KEY": "..."`)
    pattern: /(["']?[A-Z0-9_-]*(?:API[_-]?KEY|API[_-]?SECRET|SECRET[_-]?KEY|ACCESS[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|PRIVATE[_-]?KEY|SESSION[_-]?SECRET|CLIENT[_-]?SECRET|DB[_-]?PASS(?:WORD)?|PASSWORD|PASSWD|COOKIE)["']?\s*[:=]\s*["']?)([^\s"',;}\n]{6,})(["']?)/gi,
    replacement: '$1[REDACTED:SECRET]$3',
  },
];

const SENSITIVE_KEY_REGEX =
  /(?:secret|token|password|passwd|passphrase|credential|api[_-]?key|private[_-]?key|authorization|cookie|session[_-]?id|access[_-]?key|db[_-]?pass)/i;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface RedactionResult {
  text: string;
  redactedCount: number;
  matchedRules: string[];
}

export function redactSecrets(input: string): RedactionResult {
  if (!input) {
    return { text: input, redactedCount: 0, matchedRules: [] };
  }

  let output = input;
  let count = 0;
  const matched = new Set<string>();

  for (const rule of REDACTION_RULES) {
    rule.pattern.lastIndex = 0;
    output = output.replace(rule.pattern, (...args) => {
      const fullMatch = String(args[0] ?? '');
      // Avoid double-counting already redacted placeholders
      if (fullMatch.includes('[REDACTED:')) {
        return fullMatch;
      }
      count++;
      matched.add(rule.name);
      return rule.replacement.replace(/\$(\d+)/g, (_m, idx: string) => {
        const groupVal = args[Number(idx)];
        return typeof groupVal === 'string' ? groupVal : '';
      });
    });
  }

  return {
    text: output,
    redactedCount: count,
    matchedRules: Array.from(matched),
  };
}

export function redactUnknown(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return redactSecrets(value).text;
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, seen));
  }

  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (SENSITIVE_KEY_REGEX.test(key)) {
      result[key] = '[REDACTED:FIELD]';
    } else {
      result[key] = redactUnknown(val, seen);
    }
  }
  return result;
}
