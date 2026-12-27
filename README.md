# MemoryLite

> **The local-first Progressive MCP Proxy & Zero-Amnesia Memory Engine for AI Coding Agents.**  
> Cut MCP schema context bloat by **98.0%**, shield your context window from massive tool outputs by **97.5%**, and automatically recall project decisions, gotchas, and multi-hop code relationships in **<3.5ms** — with zero cloud dependencies and zero C++ native builds.

[English](README.md) · [简体中文](README.zh-CN.md) · [Architecture](docs/ARCHITECTURE.md) · [Benchmarks](docs/BENCHMARKS.md)

[![CI](https://github.com/Achivily/MemoryLite/actions/workflows/ci.yml/badge.svg)](https://github.com/Achivily/MemoryLite/actions/workflows/ci.yml)
[![Node >=22.13](https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

---

## Why MemoryLite?

Every other tool in the ecosystem solves only **half** the problem:

- **MCP Lazy Proxies** (e.g. `lazy-mcp`, `metamcp`) defer tool schemas, but have **no memory engine** — they cannot capture insights from tool runs, stop massive outputs from blowing up your context, or prevent cross-session amnesia.
- **Memory MCP Servers** (e.g. `claude-mem`, `memento`, `mcp-memory-service`) store memories, but **are not MCP proxies** — they add *even more* tools to your context window and cannot intercept or protect your other 10 upstream MCP servers.

**MemoryLite unifies both into one local-first gateway** sitting between your AI coding agent (Claude Code, Cursor, Windsurf, Codex, Cline, Antigravity) and all upstream MCP servers:

| Capability | Plain MCP | Lazy MCP Proxy | Memory MCP Server | **MemoryLite** |
| :--- | :---: | :---: | :---: | :---: |
| 95%+ MCP Schema Context Reduction (6 Meta-Tools) | ❌ | ✅ | ❌ | ✅ (**97.98% measured**) |
| Hybrid Pin Mode (Zero extra turn for hot tools) | — | ⚠️ Rare | ❌ | ✅ |
| Lazy Upstream Subprocess Spawn + Idle RAM Reaping | ❌ | ⚠️ Partial | ❌ | ✅ |
| **Smart Output Spill Shield** (73KB log → 500 tokens + FTS5) | ❌ | ❌ | ❌ | ✅ (**97.49% saved**) |
| **Passive Auto-Capture** from Upstream Tool Calls & Errors | ❌ | ❌ | ⚠️ Hooks only | ✅ (Proxy + Hooks) |
| **Just-in-Time Recall** (Auto-inject gotchas on discover/error) | ❌ | ❌ | ❌ | ✅ |
| Quad-Hybrid Search (Code/CJK BM25 + Vector + 2-Hop Graph + Decay) | ❌ | ❌ | ⚠️ Partial | ✅ (**<3ms P95**) |
| 3-Layer Progressive Disclosure (`index` → `timeline` → `full`) | ❌ | ❌ | ⚠️ Partial | ✅ (+ Hard Token Budget) |
| Bi-Temporal Supersession (Retire stale decisions) | ❌ | ❌ | ⚠️ Rare | ✅ |
| Built-in Secret Redaction (Keys, JWTs, PEM, DB Passwords) | ❌ | ❌ | ⚠️ Rare | ✅ |
| Zero Native C++ Compilation (`node:sqlite` WAL + FTS5) | ✅ | ✅ | ❌ Often `node-gyp` | ✅ |
| Embedded Local Web Studio + Markdown Mirror Export | ❌ | ⚠️ Heavy Docker | ⚠️ Separate server | ✅ (Single binary, 0 Docker) |

---

## Verified Benchmarks

Measured locally with `npm run bench` (Node.js v24, built-in `node:sqlite`, zero cloud calls — see [docs/BENCHMARKS.md](docs/BENCHMARKS.md)):

- **97.98% Schema Context Reduction**: 150 upstream tools across 5 MCP servers shrink from **46,514 tokens → 939 tokens** (saving **45,575 tokens** on every session).
- **97.49% Output Spill Shield Savings**: A 73 KB CI log shrinks from **19,916 tokens → 500 tokens**, while full text stays searchable locally via `ml_recall(excerpt_query=...)`.
- **100% Top-3 Bilingual Tool Discovery** across 150 tools (20 EN + ZH queries, Top-1 `95.0%`, MRR `0.9750`, **1.59ms P50 / 2.55ms P95**).
- **100% Recall@3 & Recall@5** across 8 retrieval dimensions (~300 noisy memories covering English, Chinese, `camelCase` symbols, 2-hop graph links, supersession, branch isolation, time range, and artifact excerpts; **2.73ms P50 / 3.43ms P95**).
- **7,888 memories/sec** local SQLite WAL batch write throughput & **1.44ms** cold-start runtime initialization.

---

## Quick Start (30 Seconds)

### 1. Install & Build
Requires **Node.js >= 22.13** (uses native `node:sqlite` — zero native compilation!).

```bash
git clone https://github.com/Achivily/MemoryLite.git
cd MemoryLite
npm install && npm run build
npm link   # exposes the global `memorylite` CLI
```

### 2. Initialize & Import Your Existing MCP Servers
MemoryLite can automatically discover your existing Claude Code, Cursor, Windsurf, Claude Desktop, or Antigravity MCP configs:

```bash
# Initialize ~/.memorylite/config.json & SQLite WAL database
memorylite init

# Preview discovered MCP servers (dry-run)
memorylite import

# Import all upstreams & rewrite client config to route through MemoryLite (creates automatic backups!)
memorylite import --apply

# Index all upstream tool schemas into local SQLite (upstreams stay idle until invoked)
memorylite sync
```

Or add upstream servers manually:

```bash
# Stdio MCP server
memorylite add github -- npx -y @modelcontextprotocol/server-github

# Read-only protected Postgres MCP server
memorylite add postgres --policy readonly -- npx -y @modelcontextprotocol/server-postgres "$DATABASE_URL"

# Remote Streamable HTTP / SSE MCP server
memorylite add linear --url https://mcp.linear.app/sse

memorylite sync
```

### 3. Connect Your AI Coding Agent

Add **only one** MCP entry to Claude Code, Cursor, Windsurf, Codex, Cline, or Antigravity:

```json
{
  "mcpServers": {
    "memorylite": {
      "command": "memorylite",
      "args": ["serve"]
    }
  }
}
```

Want multiple agents to share one warm gateway daemon? Run Streamable HTTP mode:

```bash
memorylite serve --transport http --port 3847
# Endpoint: http://127.0.0.1:3847/mcp
```

### 4. Install Anti-Amnesia Lifecycle Hooks (Optional, Recommended)

Automatically inject a `<400`-token project brief at `SessionStart` and auto-checkpoint context right before `PreCompact`:

```bash
memorylite hooks install --agent claude-code
# or portable shell hook for Cursor / other agents:
memorylite hooks install --agent generic
```

### 5. Launch the Local Web Studio

Inspect live token savings, test Quad-Hybrid memory recall, browse the tool catalog, and visualize your local knowledge graph at `http://127.0.0.1:3848`:

```bash
memorylite ui
```

---

## The 6 Meta-Tools Exposed to Your Agent

| Tool | Purpose |
| :--- | :--- |
| `ml_discover` | Search proxied MCP tools on demand without loading schemas **and** automatically surface compact related project memories (JIT Recall). |
| `ml_inspect` | Load the compacted JSON schema, last successful argument pattern, and tool-specific gotchas for one specific tool. |
| `ml_invoke` | Policy-checked execution with lazy upstream spawn, automatic **Output Spill Shield**, passive **Auto-Capture**, and error-triggered past gotcha hints. |
| `ml_recall` | 3-layer progressive memory retrieval (`index` → `timeline` → `full`) with `excerpt_query` and hard `max_tokens` budget enforcement. |
| `ml_remember` | Save `decision`, `gotcha`, `fact`, `procedure`, `preference`, or `task` memories with automatic secret redaction, deduplication, entity graph linking, and `supersedes` conflict evolution. |
| `ml_session` | `brief` (ultra-compact `<400`-token startup summary), `checkpoint` (pre-compaction snapshot), `status` (live token telemetry & upstream health), or `forget`. |

---

## Configuration (`~/.memorylite/config.json`)

```json
{
  "version": 1,
  "embedding": {
    "provider": "local-hash",
    "dimensions": 512
  },
  "proxy": {
    "mode": "meta",
    "maxOutputTokens": 1200,
    "autoCapture": true,
    "autoRecall": true,
    "autoRecallMaxTokens": 180,
    "defaultIdleTimeoutMs": 300000,
    "defaultPolicy": "allow",
    "denyPatterns": ["*delete_repository*", "*drop_table*"],
    "pinnedTools": []
  },
  "memory": {
    "defaultScope": "project",
    "redactSecrets": true,
    "dedupThreshold": 0.86,
    "defaultRecallMaxTokens": 1500
  },
  "upstreams": {}
}
```

### Optional Neural Embedding Upgrade
Out of the box, MemoryLite uses its zero-dependency `local-hash-512` embedder (sub-millisecond, 100% offline). To upgrade to local Ollama or any OpenAI-compatible embedding model (with automatic offline fallback):

```json
"embedding": {
  "provider": "ollama",
  "baseUrl": "http://127.0.0.1:11434",
  "model": "nomic-embed-text"
}
```

---

## CLI Reference

```bash
memorylite init                     # Create config & SQLite WAL DB
memorylite import [--apply]         # Discover & migrate existing MCP configs (with backup)
memorylite add <id> -- <cmd...>     # Add stdio upstream MCP server
memorylite add <id> --url <url>     # Add HTTP/SSE upstream MCP server
memorylite remove <id>              # Remove upstream MCP server
memorylite list                     # Show configured upstreams & cached tools
memorylite sync [serverId]          # Refresh offline tool catalog index
memorylite serve [--transport http] # Run MCP proxy (stdio default, or Streamable HTTP)
memorylite remember "<text>"        # Save memory from terminal
memorylite recall "<query>"         # Query memory from terminal
memorylite brief                    # Print <400-token project brief
memorylite export --dir ./memories  # Export human-readable Markdown mirror + INDEX.md
memorylite hooks install            # Install SessionStart & PreCompact anti-amnesia hooks
memorylite stats                    # Print cumulative token savings telemetry
memorylite ui [--port 3848]         # Launch local Web Studio dashboard
memorylite doctor                   # Verify Node.js, SQLite WAL, FTS5, and config health
```

---

## Development & Verification

```bash
npm run typecheck   # Strict TypeScript checking
npm run build       # Compile ESM dist + CLI binary
npm test            # Unit + integration + real multi-upstream Stdio & HTTP E2E tests
npm run bench       # Reproducible compression, spill-shield, accuracy, and latency benchmarks
```

---

## License

[MIT](LICENSE) © 2026 VeyFlux (Achivily)
