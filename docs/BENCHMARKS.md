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
| Direct MCP Connection (Baseline) | 150 | 45,410 tokens | — | — |
| **MemoryLite Proxy (`meta` mode)** | **6** | **930 tokens** | **44,480 tokens** | **97.95%** |

---

## 2. Smart Output Spill Shield (73 KB Verbose Tool Output)

Simulates an upstream tool (`kubernetes__get_pod_logs`) returning 700 lines (~73.4 KB) of verbose logs containing a hidden fatal error on line 488.

| Metric | Direct Tool Output | MemoryLite Output Shield |
| :--- | :---: | :---: |
| Raw Payload Size | 73,384 bytes | Persisted locally as searchable `artifact` |
| Context Window Tokens Consumed | 19,244 tokens | **446 tokens** |
| Tokens Saved in Single Call | — | **18,798 tokens (97.68% reduction)** |
| Error Line Visibility | Buried in 700 lines | Extracted immediately into preview + `ml_recall(excerpt_query)` |

---

## 3. Hybrid Tool Discovery Accuracy & Latency (150-Tool Catalog)

Evaluates 15 natural-language developer intent queries across all 5 domains (`github`, `postgres`, `kubernetes`, `slack`, `filesystem`).

| Metric | Measured Result |
| :--- | :---: |
| Catalog Size | 150 tools |
| Top-1 Accuracy | **93.3%** |
| Top-3 Accuracy | **100.0%** |
| Mean Reciprocal Rank (MRR) | **0.9667** |
| P50 Search Latency | **1.45 ms** |
| P95 Search Latency | **2.69 ms** |

---

## 4. Quad-Hybrid Memory Recall Accuracy & Latency (~300 Memories)

Evaluates recall under noise (285 background worklog records + targeted golden records testing **camelCase code symbols**, **Chinese queries**, **2-hop knowledge graph spreading activation** with zero literal keyword overlap, and **bi-temporal supersession** filtering stale decisions).

| Metric | Measured Result |
| :--- | :---: |
| Corpus Size | 291 memories |
| Recall@3 | **100.0%** |
| Recall@5 | **100.0%** |
| P50 Recall Latency | **2.53 ms** |
| P95 Recall Latency | **2.92 ms** |

---

## Reproducing Locally

```bash
git clone https://github.com/Achivily/MemoryLite.git
cd MemoryLite
npm install
npm test
npm run bench
```
