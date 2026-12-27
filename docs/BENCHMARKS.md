# MemoryLite Benchmarks

All numbers below are **reproducible, locally measured results** generated directly by running:

```bash
npm run bench
```

No synthetic paper math or unverified extrapolations — every metric is executed against MemoryLite's real SQLite WAL + FTS5 storage engine, 512-dim local embedder, Output Spill Shield, and Quad-Hybrid RRF scorer.

---

## Reference Test Environment

| Property | Value |
| :--- | :--- |
| Runtime | Node.js `v24.22.3` |
| Hardware / OS | `darwin-arm64` (Apple Silicon) |
| Storage Engine | Built-in `node:sqlite` (SQLite WAL + FTS5, zero native add-ons) |
| Default Embedder | `local-hash-512` (zero external network / model downloads) |

---

## 1. MCP Schema Context Compression (150 Tools Across 5 Servers)

Simulates a realistic engineering setup with 5 upstream MCP servers (`github`, `postgres`, `kubernetes`, `slack`, `filesystem`) totaling **150 tools** with realistic JSON Schemas and parameter descriptions.

| Setup | Exposed Tools | Initial Context Cost | Tokens Saved / Session Turn | Compression |
| :--- | :---: | :---: | :---: | :---: |
| Direct MCP Connection (Baseline) | 150 | 46,514 tokens | — | — |
| **MemoryLite Proxy (`meta` mode)** | **6** | **939 tokens** | **45,575 tokens** | **97.98%** |

---

## 2. Smart Output Spill Shield (73 KB Verbose Tool Output)

Simulates an upstream tool (`kubernetes__get_pod_logs`) returning 700 lines (~73.4 KB) of verbose logs containing a hidden fatal error on line 488.

| Metric | Direct Tool Output | MemoryLite Output Shield |
| :--- | :---: | :---: |
| Raw Payload Size | 73,384 bytes | Persisted locally as searchable `artifact` |
| Context Window Tokens Consumed | 19,916 tokens | **500 tokens** |
| Tokens Saved in Single Call | — | **19,416 tokens (97.49% reduction)** |
| Error Line Visibility | Buried in 700 lines | Extracted immediately into preview + `ml_recall(excerpt_query)` |

---

## 3. Bilingual Hybrid Tool Discovery Accuracy & Latency (150-Tool Catalog)

Evaluates 20 developer intent queries (15 English + 5 Chinese natural-language queries) across all 5 English MCP domains (`github`, `postgres`, `kubernetes`, `slack`, `filesystem`).

| Metric | Measured Result |
| :--- | :---: |
| Catalog Size | 150 tools |
| Evaluated Queries | 20 (15 EN + 5 ZH) |
| Top-1 Accuracy | **95.0%** |
| Top-3 Accuracy | **100.0%** |
| Mean Reciprocal Rank (MRR) | **0.9750** |
| P50 Search Latency | **1.59 ms** |
| P95 Search Latency | **2.55 ms** |

---

## 4. Quad-Hybrid Memory Recall Accuracy & Latency (~300 Memories)

Evaluates 8 dimensions under noise (285 background worklog records + targeted golden records covering **English semantic**, **Chinese gotchas**, **`camelCase` code symbols**, **2-hop knowledge graph spreading activation**, **bi-temporal supersession**, **branch isolation**, **time-range filtering**, and **in-artifact `excerpt_query` extraction**).

| Metric | Measured Result |
| :--- | :---: |
| Corpus Size | 297 memories |
| Evaluated Dimensions | 8 |
| Recall@3 | **100.0%** |
| Recall@5 | **100.0%** |
| P50 Recall Latency | **2.73 ms** |
| P95 Recall Latency | **3.43 ms** |

---

## 5. Local Storage Throughput & Cold Start

| Metric | Measured Result |
| :--- | :---: |
| SQLite WAL Batch Write Throughput | **7,888.2 memories/sec** (285 writes in 36.13 ms) |
| Cold-Start Runtime Initialization | **1.44 ms** |

---

## Reproducing Locally

```bash
git clone https://github.com/Achivily/MemoryLite.git
cd MemoryLite
npm install
npm test
npm run bench
```
