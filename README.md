<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg">
  <img alt="MemoryLite" src="./assets/banner-dark.svg" width="840">
</picture>

<br/>

<p>
  <a href="https://github.com/Achivily/MemoryLite/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/Achivily/MemoryLite/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI" alt="CI Status"/>
  </a>
  <a href="https://nodejs.org">
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.13"/>
  </a>
  <a href="https://www.typescriptlang.org">
    <img src="https://img.shields.io/badge/TypeScript-Strict%20ESM-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript"/>
  </a>
  <a href="docs/BENCHMARKS.md">
    <img src="https://img.shields.io/badge/Context%20Saved-98%25-10b981?style=flat-square" alt="98% Context Saved"/>
  </a>
  <a href="#what-it-actually-does">
    <img src="https://img.shields.io/badge/Storage-Local%20SQLite-0ea5e9?style=flat-square&logo=sqlite&logoColor=white" alt="Local SQLite"/>
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" alt="MIT License"/>
  </a>
</p>

<p>
  <strong>English</strong> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a>
</p>

</div>

---

If you connect 5–10 MCP servers to Claude Code, Cursor, Windsurf, or Codex, two annoying things happen right away:

1. **Your context window fills up before you type a word.** Loading 150 tool definitions eats ~46,000 tokens on turn one, and a single big CI log or SQL dump can burn another 20,000.
2. **Your agent forgets everything tomorrow.** Start a fresh chat or hit context compaction, and it forgets the conventions you agreed on and repeats bugs you already fixed.

**MemoryLite sits quietly between your coding agent and all your MCP servers.** Everything runs locally in one SQLite file—no Docker, no cloud account, no native C++ build headaches.

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/workflow-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/workflow-light.svg">
  <img alt="Before and After MemoryLite" src="./assets/workflow-dark.svg" width="840">
</picture>
</div>

---

## What It Actually Does

- **Keeps tools tucked away until needed.** Instead of dumping 150 tool definitions into every prompt, MemoryLite shows your agent 6 tiny tools (`~939 tokens` total). Your agent searches for a tool only when a task calls for it.
- **Starts MCP servers lazily, sleeps them when idle.** Tool lists are cached locally in SQLite. Upstream servers only start when actually invoked and shut down automatically after being idle.
- **Protects your chat from huge outputs.** When a tool returns a 70 KB log or huge search dump, MemoryLite saves the full text locally and sends back a short preview (head, tail, and error lines) plus a handle so the agent can search inside it on demand.
- **Remembers as you work.** Tool errors, architectural decisions, and project quirks are captured and linked to files and symbols automatically. Next time the agent searches for a tool or hits a related error, relevant notes pop up right away.
- **Redacts secrets before saving.** API keys, GitHub tokens, JWTs, private keys, and database passwords are stripped automatically before anything touches disk.

---

## Quick Start

Requires **Node.js 22.13+** (uses Node's built-in `node:sqlite`, so `npm install` needs zero native compilers).

### 1. Install

```bash
git clone https://github.com/Achivily/MemoryLite.git
cd MemoryLite
npm install && npm run build
npm link
```

### 2. Import your existing MCP servers

MemoryLite automatically detects configs from Claude Code, Cursor, Windsurf, Claude Desktop, and Antigravity:

```bash
memorylite init            # creates ~/.memorylite/config.json & SQLite DB
memorylite import          # preview what it found (changes nothing yet)
memorylite import --apply  # migrates servers & saves a timestamped backup first
memorylite sync            # caches all tool lists locally
```

Prefer adding servers manually?

```bash
# Local stdio MCP server
memorylite add github -- npx -y @modelcontextprotocol/server-github

# Read-only guard for databases (blocks write/drop tools)
memorylite add postgres --policy readonly -- npx -y @modelcontextprotocol/server-postgres "$DATABASE_URL"

# Remote HTTP / SSE MCP server
memorylite add linear --url https://mcp.linear.app/sse

memorylite sync
```

### 3. Point your AI coding agent to MemoryLite

If you didn't use `memorylite import --apply`, add this single entry to your agent's MCP config:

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

That's it. Next time you open your coding agent, it connects through MemoryLite automatically.

---

## Helpful Extras

### Local Dashboard (`memorylite ui`)
Open a clean local web view at `http://127.0.0.1:3848` to see how many tokens you've saved, test memory search, browse cached tools, and inspect your project's entity graph.

```bash
memorylite ui
```

### Anti-Amnesia Hooks (Claude Code & others)
Automatically inject a short `<400`-token project summary when a new session starts, and save a checkpoint right before context compaction:

```bash
memorylite hooks install --agent claude-code
# or generate a portable shell hook for Cursor / other tools:
memorylite hooks install --agent generic
```

### Readable Markdown Backup
Want to read or version-control your project memories as normal files?

```bash
memorylite export --dir ./memories
```

---

## Benchmarks

Every number below is measured locally on this repo—run `npm run bench` anytime to verify on your own machine ([full report](docs/BENCHMARKS.md)):

| Scenario | Without MemoryLite | With MemoryLite | Improvement |
| :--- | :---: | :---: | :---: |
| 150 tools across 5 MCP servers (Turn 1) | 46,514 tokens | **939 tokens** | **97.98% smaller** |
| 73 KB CI failure log returned by a tool | 19,916 tokens | **500 tokens** | **97.49% smaller** |
| Finding the right tool (20 EN + ZH queries / 150 tools) | — | **100% Top-3** (`95%` Top-1) | **2.35 ms P95** |
| Recalling project memories (8 tests / ~300 records) | — | **100% Recall@3** | **3.05 ms P95** |
| Local SQLite write speed & cold start | — | **8,294 writes/s** | **1.26 ms startup** |

---

## The 6 Tools Your Agent Sees

| Tool | What the agent uses it for |
| :--- | :--- |
| `ml_discover` | Search for tools by intent (English or Chinese) and get related past notes at the same time. |
| `ml_inspect` | Read the exact input parameters for one specific tool before calling it. |
| `ml_invoke` | Run the tool (starts the upstream server on demand, guards against huge outputs, remembers useful results). |
| `ml_recall` | Search memories as short titles first, inspect nearby timeline events, or expand a specific record/log snippet. |
| `ml_remember` | Save a decision, gotcha, preference, or task—and optionally mark an older decision as outdated. |
| `ml_session` | Grab a short startup summary, save a checkpoint, view token savings, or delete memories. |

---

<details>
<summary><strong>Advanced options: Hybrid mode, HTTP gateway, Ollama embeddings & CLI reference</strong></summary>

### Keep favorite tools pinned (`hybrid` mode)
Want 2–3 everyday tools exposed directly without an extra search step, while keeping the other 140 lazy?

```bash
memorylite serve --mode hybrid
```

Add tool names to `proxy.pinnedTools` in `~/.memorylite/config.json` (e.g. `["github__create_pull_request"]`).

### Share one gateway across multiple agents (HTTP mode)
```bash
memorylite serve --transport http --port 3847
# MCP endpoint: http://127.0.0.1:3847/mcp
# If binding beyond localhost, pass --token <secret>
```

### Optional local Ollama / OpenAI-compatible embeddings
MemoryLite works 100% offline out of the box with zero downloads. To pair it with Ollama (`nomic-embed-text`, `bge-m3`, etc.), update `~/.memorylite/config.json`:

```json
{
  "embedding": {
    "provider": "ollama",
    "baseUrl": "http://127.0.0.1:11434",
    "model": "nomic-embed-text"
  }
}
```

### Full CLI cheat sheet
```bash
memorylite init                       # Create config & local SQLite database
memorylite import [--apply]           # Scan & migrate Claude / Cursor / Windsurf / Antigravity
memorylite add <id> -- <cmd...>       # Register a stdio MCP server
memorylite add <id> --url <url>       # Register an HTTP / SSE MCP server
memorylite remove <id>                # Remove an upstream server
memorylite list                       # List servers and cached tool counts
memorylite sync [serverId]            # Refresh cached tool schemas
memorylite serve [--transport http]   # Start the MCP proxy (stdio by default)
memorylite remember "<text>"          # Save a note from the terminal
memorylite recall "<query>"           # Search memories from the terminal
memorylite brief                      # Print a compact startup brief
memorylite export --dir ./memories    # Export readable Markdown files
memorylite hooks install              # Install SessionStart & PreCompact hooks
memorylite stats                      # Show cumulative token savings
memorylite ui                         # Launch local dashboard (127.0.0.1:3848)
memorylite doctor                     # Check Node, SQLite FTS5, and config health
```

</details>

---

## Development

```bash
npm run typecheck   # TypeScript strict check
npm run build       # Build dist/ and CLI binary
npm test            # 35 unit, security, and real stdio/HTTP E2E tests
npm run bench       # Run local benchmark suite
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for internals, [SECURITY.md](SECURITY.md) for the security model, and [CONTRIBUTING.md](CONTRIBUTING.md) if you'd like to contribute.

## License

[MIT](LICENSE) © 2026 VeyFlux
