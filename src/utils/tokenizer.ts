/**
 * Code-aware & CJK-aware tokenization + fast token counting.
 * Designed so SQLite FTS5 excels at English prose, camelCase/snake_case code symbols,
 * file paths, error codes, and Chinese/Japanese/Korean queries without native extensions.
 */

const CJK_REGEX = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
const CJK_RUN_REGEX = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+/g;
const ASCII_TOKEN_REGEX = /[A-Za-z0-9_./:-]+/g;

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'have',
  'has',
  'had',
  'was',
  'were',
  'are',
  'not',
  'but',
  'you',
  'your',
  'can',
  'will',
  'use',
  'using',
]);

/**
 * Estimate LLM token count accurately across ASCII prose, code, JSON, and CJK text.
 * Calibrated against cl100k_base / o200k_base heuristics without heavy WASM tokenizers.
 */
export function estimateTokens(input: unknown): number {
  if (input === null || input === undefined) return 0;
  const text = typeof input === 'string' ? input : JSON.stringify(input);
  if (!text) return 0;

  let cjkCount = 0;
  let asciiWordChars = 0;
  let punctuationCount = 0;
  let whitespaceCount = 0;

  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0x20000 && code <= 0x2fa1f)
    ) {
      cjkCount++;
    } else if (
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      ch === '_'
    ) {
      asciiWordChars++;
    } else if (code <= 32) {
      whitespaceCount++;
    } else {
      punctuationCount++;
    }
  }

  const asciiTokens = asciiWordChars / 3.8;
  const punctTokens = punctuationCount * 0.55;
  const cjkTokens = cjkCount * 0.9;
  const spaceTokens = whitespaceCount * 0.12;
  return Math.max(1, Math.ceil(asciiTokens + punctTokens + cjkTokens + spaceTokens));
}

/**
 * Truncate a string so its estimated token count stays strictly within `maxTokens`
 * (works accurately for both ASCII and CJK text).
 */
export function sliceToTokenBudget(text: string, maxTokens: number): string {
  if (!text || maxTokens <= 0) return '';
  if (estimateTokens(text) <= maxTokens) return text;

  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, lo);
}

/**
 * Split camelCase / PascalCase / snake_case / kebab-case / dotted identifiers into searchable parts.
 */
export function splitIdentifier(token: string): string[] {
  const results: string[] = [];
  const clean = token.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
  if (!clean) return results;

  const lowerFull = clean.toLowerCase();
  if (lowerFull.length >= 2) {
    results.push(lowerFull);
  }

  const segments = clean.split(/[_\-./:]+/).filter(Boolean);
  for (const seg of segments) {
    const camelParts = seg
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(/\s+/)
      .filter(Boolean);

    for (const part of camelParts) {
      const lp = part.toLowerCase();
      if (lp.length >= 2) {
        results.push(lp);
      }
    }
  }

  return results;
}

/**
 * Generate CJK unigrams and bigrams so Chinese/Japanese/Korean phrases match smoothly in SQLite FTS5.
 */
export function splitCjkRun(run: string): string[] {
  const out: string[] = [];
  const chars = Array.from(run);
  if (chars.length === 1) {
    out.push(chars[0]!);
    return out;
  }
  for (let i = 0; i < chars.length; i++) {
    if (i < chars.length - 1) {
      out.push(chars[i]! + chars[i + 1]!);
    }
    if (chars.length <= 6) {
      out.push(chars[i]!);
    }
  }
  if (chars.length <= 6) {
    out.push(run);
  }
  return out;
}

/**
 * Produce normalized lowercase space-separated tokens for FTS5 indexing.
 */
export function tokenizeForIndex(text: string): string {
  if (!text) return '';
  const tokens: string[] = [];
  const seen = new Set<string>();

  const push = (t: string) => {
    const safe = t
      .toLowerCase()
      .replace(/[^a-z0-9\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g, '');
    if (!safe) return;
    if (!seen.has(safe)) {
      seen.add(safe);
      tokens.push(safe);
    }
  };

  for (const match of text.matchAll(ASCII_TOKEN_REGEX)) {
    for (const part of splitIdentifier(match[0])) {
      push(part);
    }
  }

  for (const match of text.matchAll(CJK_RUN_REGEX)) {
    for (const gram of splitCjkRun(match[0])) {
      push(gram);
    }
  }

  return tokens.join(' ');
}

/**
 * Extract normalized search terms (deduplicated) for query matching, embedding, and reranking.
 */
export function extractSearchTerms(query: string): string[] {
  if (!query) return [];
  const terms: string[] = [];
  const seen = new Set<string>();

  const push = (t: string) => {
    const safe = t
      .toLowerCase()
      .replace(/[^a-z0-9\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g, '');
    if (!safe) return;
    if (!CJK_REGEX.test(safe) && safe.length < 2) return;
    if (!CJK_REGEX.test(safe) && STOP_WORDS.has(safe)) return;
    if (!seen.has(safe)) {
      seen.add(safe);
      terms.push(safe);
    }
  };

  for (const match of query.matchAll(ASCII_TOKEN_REGEX)) {
    for (const part of splitIdentifier(match[0])) {
      push(part);
    }
  }

  for (const match of query.matchAll(CJK_RUN_REGEX)) {
    const chars = Array.from(match[0]);
    if (chars.length === 1) {
      push(chars[0]!);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        push(chars[i]! + chars[i + 1]!);
      }
      if (chars.length <= 4) {
        push(match[0]);
      }
    }
  }

  return terms.slice(0, 24);
}

/**
 * Build a safe SQLite FTS5 MATCH expression (never throws syntax errors on special chars).
 */
export function buildSafeFtsQuery(query: string): string | null {
  const terms = extractSearchTerms(query);
  if (terms.length === 0) return null;

  const clauses = terms.map((term) => {
    const escaped = term.replace(/"/g, '');
    if (!CJK_REGEX.test(escaped) && escaped.length >= 3) {
      return `"${escaped}"*`;
    }
    return `"${escaped}"`;
  });

  return clauses.join(' OR ');
}
