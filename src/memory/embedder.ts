import type { EmbeddingConfig } from '../types.js';
import { extractSearchTerms } from '../utils/tokenizer.js';

export interface EmbeddingResult {
  providerId: string;
  vector: Float32Array;
}

export interface EmbeddingProvider {
  readonly id: string;
  readonly dimensions: number;
  embed(text: string): Promise<Float32Array>;
  embedWithProvider?(text: string): Promise<EmbeddingResult>;
  embedSync?(text: string): Float32Array;
}

function fnv1a(str: string, seed = 2166136261): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function assertHttpUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported embedding URL protocol: "${parsed.protocol}"`);
  }
  return parsed;
}

async function readBoundedJson(res: Response, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader && Number(lenHeader) > maxBytes) {
    throw new Error(`Embedding response exceeded max size (${maxBytes} bytes)`);
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new Error(`Embedding response exceeded max size (${maxBytes} bytes)`);
  }
  return JSON.parse(new TextDecoder().decode(buf));
}

/**
 * Lightweight, zero-dependency, offline sub-millisecond dense embedding provider.
 */
export class LocalHashEmbedder implements EmbeddingProvider {
  readonly id: string;
  readonly dimensions: number;

  constructor(dimensions = 512) {
    this.dimensions = dimensions;
    this.id = `local-hash-${dimensions}`;
  }

  embedSync(text: string): Float32Array {
    const vec = new Float32Array(this.dimensions);
    if (!text) return vec;

    const terms = extractSearchTerms(text);
    const addFeature = (feature: string, weight: number) => {
      const h1 = fnv1a(feature, 2166136261);
      const h2 = fnv1a(feature, 374761393);
      const idx1 = h1 % this.dimensions;
      const sign1 = (h2 & 1) === 0 ? 1 : -1;
      vec[idx1] = (vec[idx1] ?? 0) + sign1 * weight;

      const idx2 = (h2 >>> 1) % this.dimensions;
      const sign2 = (h1 & 1) === 0 ? 1 : -1;
      vec[idx2] = (vec[idx2] ?? 0) + sign2 * weight * 0.5;
    };

    for (const term of terms) {
      addFeature(`t:${term}`, 1.8);

      if (term.length >= 5 && /^[a-z]+$/.test(term)) {
        addFeature(`p4:${term.slice(0, 4)}`, 0.85);
        if (term.length >= 6) {
          addFeature(`p5:${term.slice(0, 5)}`, 0.95);
        }
      }

      if (term.length >= 4 && /^[a-z0-9]+$/.test(term)) {
        const padded = `^${term}$`;
        for (let i = 0; i <= padded.length - 3; i++) {
          addFeature(`g:${padded.slice(i, i + 3)}`, 0.35);
        }
      }
    }

    for (let i = 0; i < terms.length - 1; i++) {
      addFeature(`b:${terms[i]}_${terms[i + 1]}`, 1.1);
    }

    return normalizeVector(vec);
  }

  async embed(text: string): Promise<Float32Array> {
    return this.embedSync(text);
  }

  async embedWithProvider(text: string): Promise<EmbeddingResult> {
    return { providerId: this.id, vector: this.embedSync(text) };
  }
}

/**
 * Optional Ollama / OpenAI-compatible remote/local dense neural embedder.
 * When offline, returns an explicit fallback `providerId` so vector spaces are never polluted.
 */
export class RemoteEmbedder implements EmbeddingProvider {
  readonly id: string;
  readonly dimensions: number;
  private readonly config: EmbeddingConfig;
  private readonly fallback: LocalHashEmbedder;

  constructor(config: EmbeddingConfig) {
    this.config = config;
    this.dimensions = config.dimensions ?? 768;
    const model =
      config.model ?? (config.provider === 'ollama' ? 'nomic-embed-text' : 'text-embedding-3-small');
    this.id = `${config.provider}:${model}`;
    this.fallback = new LocalHashEmbedder(512);
  }

  async embedWithProvider(text: string): Promise<EmbeddingResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 8000);

    try {
      if (this.config.provider === 'ollama') {
        const base = assertHttpUrl(this.config.baseUrl ?? 'http://127.0.0.1:11434');
        const endpoint = new URL('/api/embeddings', base);
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: this.config.model ?? 'nomic-embed-text',
            prompt: text.slice(0, 6000),
          }),
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`Ollama embedding HTTP ${res.status}`);
        const json = (await readBoundedJson(res)) as { embedding?: number[] };
        if (!Array.isArray(json.embedding) || json.embedding.length === 0) {
          throw new Error('Ollama returned empty embedding');
        }
        return {
          providerId: this.id,
          vector: normalizeVector(new Float32Array(json.embedding)),
        };
      }

      const baseStr = (this.config.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
      const endpoint = assertHttpUrl(`${baseStr}/embeddings`);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.config.apiKey) {
        headers.Authorization = `Bearer ${this.config.apiKey}`;
      }
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.config.model ?? 'text-embedding-3-small',
          input: text.slice(0, 8000),
        }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`OpenAI-compatible embedding HTTP ${res.status}`);
      const json = (await readBoundedJson(res)) as { data?: Array<{ embedding?: number[] }> };
      const vec = json.data?.[0]?.embedding;
      if (!Array.isArray(vec) || vec.length === 0) {
        throw new Error('Embedding endpoint returned empty data');
      }
      return {
        providerId: this.id,
        vector: normalizeVector(new Float32Array(vec)),
      };
    } catch {
      // Tag explicitly with fallback providerId so spaces never mix
      return {
        providerId: this.fallback.id,
        vector: this.fallback.embedSync(text),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async embed(text: string): Promise<Float32Array> {
    const res = await this.embedWithProvider(text);
    return res.vector;
  }
}

export async function embedText(provider: EmbeddingProvider, text: string): Promise<EmbeddingResult> {
  if (provider.embedWithProvider) {
    return provider.embedWithProvider(text);
  }
  return {
    providerId: provider.id,
    vector: await provider.embed(text),
  };
}

export function normalizeVector(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    normSq += v * v;
  }
  if (normSq <= 1e-12) return vec;
  const invNorm = 1 / Math.sqrt(normSq);
  for (let i = 0; i < vec.length; i++) {
    vec[i] = vec[i]! * invNorm;
  }
  return vec;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
  }
  return dot;
}

export function createEmbeddingProvider(config: EmbeddingConfig): EmbeddingProvider {
  if (config.provider === 'ollama' || config.provider === 'openai-compatible') {
    return new RemoteEmbedder(config);
  }
  return new LocalHashEmbedder(config.dimensions ?? 512);
}
