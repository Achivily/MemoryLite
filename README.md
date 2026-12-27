<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg">
  <img alt="MemoryLite" src="./assets/banner-dark.svg" width="840">
</picture>

<br/>

<p>
  <a href="https://github.com/Achivily/MemoryLite/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Achivily/MemoryLite/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI" alt="CI Status"/></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.16-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 22.16"/></a>
  <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-Strict%20ESM-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript"/></a>
  <a href="docs/BENCHMARKS.md"><img src="https://img.shields.io/badge/Context%20Saved-98%25-10b981?style=flat-square" alt="98% Context Saved"/></a>
  <a href="#why-memorylite"><img src="https://img.shields.io/badge/Storage-Local%20SQLite-0ea5e9?style=flat-square&logo=sqlite&logoColor=white" alt="Local SQLite"/></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" alt="MIT License"/></a>
</p>

<p>
  <strong>English</strong> ·
  <a href="README.zh-CN.md">简体中文</a> ·
  <a href="#one-line-install">Install</a> ·
  <a href="#supported-agents">Supported Agents</a> ·
  <a href="#quick-setup-mcpjson">.mcp.json</a> ·
  <a href="#benchmarks">Benchmarks</a>
</p>

<h3>Cut MCP context bloat by 98% and give your AI coding agent automatic local memory.</h3>

<p>
  <img src="./assets/demo.gif" alt="MemoryLite Live Context Window Comparison Demo — 66,430 tokens down to 1,439 tokens (-97.8%)" width="840"/>
</p>

</div>

---

## One-Line Install

Requires **Node.js 22.16+** (uses Node's built-in `node:sqlite` + FTS5 — zero Docker, zero cloud, zero C++ compiler).

```bash
curl -fsSL https://raw.githubusercontent.com/Achivily/MemoryLite/main/scripts/install.sh | bash
```

Then migrate your existing MCP servers in 10 seconds:

```bash
memorylite init            # create ~/.memorylite/config.json & local SQLite DB
memorylite import --apply  # auto-import existing MCP servers (creates backup first)
memorylite sync            # cache tool lists locally so servers wake only when called
```

<details>
<summary>Prefer manual install via git?</summary>

```bash
git clone https://github.com/Achivily/MemoryLite.git
cd MemoryLite
npm install && npm run build && npm link
```

</details>

---

## Supported Agents

MemoryLite speaks standard MCP (`stdio` and `Streamable HTTP`), so it drops right into any modern AI coding agent:

| Agent / IDE | Transport | Auto-Import | Anti-Amnesia Hooks |
| :--- | :---: | :---: | :---: |
| **Claude Code** | `stdio` / `HTTP` | ✅ | ✅ (`SessionStart` + `PreCompact`) |
| **OpenCode** | `stdio` / `HTTP` | ✅ (`--file`) | ✅ (portable shell hook) |
| **Cursor** | `stdio` / `HTTP` | ✅ | ✅ (portable shell hook) |
| **Windsurf** | `stdio` / `HTTP` | ✅ | ✅ (portable shell hook) |
| **Codex CLI** | `stdio` / `HTTP` | ✅ (`--file`) | ✅ (portable shell hook) |
| **Cline / Roo Code** | `stdio` / `HTTP` | ✅ (`--file`) | ✅ (portable shell hook) |
| **Antigravity** | `stdio` / `HTTP` | ✅ | ✅ (portable shell hook) |
| **VS Code Copilot** | `stdio` / `HTTP` | ✅ (`--file`) | ✅ (portable shell hook) |

---

## Quick Setup (`.mcp.json`)

Drop a `.mcp.json` into your project root (or copy [`.mcp.json.example`](.mcp.json.example)) to connect Claude Code, OpenCode, or Cursor in one step:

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

Want to add upstream servers by hand instead of `memorylite import`?

```bash
# Local stdio MCP server
memorylite add github -- npx -y @modelcontextprotocol/server-github

# Read-only guard for databases (blocks write/drop tools)
memorylite add postgres --policy readonly -- npx -y @modelcontextprotocol/server-postgres "$DATABASE_URL"

# Remote HTTP / SSE MCP server
memorylite add linear --url https://mcp.linear.app/sse

memorylite sync
```

---

## Why MemoryLite?

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/workflow-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="./assets/workflow-light.svg">
  <img alt="Before and After MemoryLite" src="./assets/workflow-dark.svg" width="840">
</picture>
</div>

- **Tools stay tucked away until needed.** Instead of injecting 150 tool definitions (`~46,514 tokens`) on turn one, MemoryLite exposes 6 tiny tools (`939 tokens` total). Your agent discovers a tool only when a task calls for it.
- **Lazy startup, automatic sleep.** Upstream MCP servers start only when invoked and shut down automatically after being idle.
- **Shields your chat from huge outputs.** A 73 KB CI log or SQL dump is saved locally and returned as a compact `500-token` preview (head, tail, and error lines) plus a handle to search inside it on demand.
- **Remembers across sessions automatically.** Tool errors, architecture choices, and project quirks are captured in local SQLite and surfaced right when you search for a tool or hit a related bug tomorrow.
- **Scrubs secrets before touching disk.** API keys, GitHub tokens, JWTs, private keys, and DB passwords are automatically redacted before saving.

---

## Benchmarks

Real numbers measured locally — run `npm run bench` anytime to reproduce ([full report](docs/BENCHMARKS.md)):

| Scenario | Without MemoryLite | With MemoryLite | Improvement |
| :--- | :---: | :---: | :---: |
| 150 tools across 5 MCP servers (Turn 1) | 46,514 tokens | **939 tokens** | **97.98% smaller** |
| 73 KB CI failure log returned by a tool | 19,916 tokens | **500 tokens** | **97.49% smaller** |
| Finding the right tool (20 EN + ZH queries / 150 tools) | — | **100% Top-3** (`95%` Top-1) | **2.35 ms P95** |
| Recalling project memories (8 tests / ~300 records) | — | **100% Recall@3** | **3.05 ms P95** |
| Local SQLite write speed & cold start | — | **8,294 writes/s** | **1.26 ms startup** |

---

## Helpful Extras

- **Local Dashboard**: run `memorylite ui` and open `http://127.0.0.1:3848` to inspect live token savings, test memory search, browse cached tools, and view your project's entity graph.
- **Anti-Amnesia Hooks**: run `memorylite hooks install --agent claude-code` to auto-inject a `<400`-token project brief on `SessionStart` and auto-checkpoint right before `PreCompact`.
- **Markdown Mirror Export**: run `memorylite export --dir ./memories` to export your SQLite memory bank into clean, Git-friendly Markdown files.

---

## The 6 Tools Your Agent Sees

| Tool | What it does |
| :--- | :--- |
| `ml_discover` | Search for tools by intent (English or Chinese) and surface related past notes at the same time. |
| `ml_inspect` | Fetch the exact input parameters for one specific tool right before calling it. |
| `ml_invoke` | Run the tool (starts upstream lazily, shields against huge outputs, remembers useful outcomes). |
| `ml_recall` | Browse short memory titles first, view nearby timeline events, or expand a specific record/log snippet. |
| `ml_remember` | Save a decision, gotcha, preference, or task — and optionally mark an older decision as outdated. |
| `ml_session` | Grab a short startup summary, save a checkpoint, view token savings, or delete memories. |

---

<details>
<summary><strong>Advanced options: Hybrid mode, HTTP gateway, Ollama embeddings & CLI reference</strong></summary>

### Pin everyday tools directly (`hybrid` mode)
Keep 2–3 favorite tools directly exposed while leaving the other 140 lazy:

```bash
memorylite serve --mode hybrid
```

Add tool names to `proxy.pinnedTools` in `~/.memorylite/config.json` (e.g. `["github__create_pull_request"]`).

### Share one gateway across multiple agents (Streamable HTTP)
```bash
memorylite serve --transport http --port 3847
# Endpoint: http://127.0.0.1:3847/mcp
# Pass --token <secret> when binding beyond localhost
```

### Optional local Ollama / OpenAI-compatible embeddings
MemoryLite works 100% offline with zero model downloads. To pair it with Ollama (`nomic-embed-text`, `bge-m3`, etc.), edit `~/.memorylite/config.json`:

```json
{
  "embedding": {
    "provider": "ollama",
    "baseUrl": "http://127.0.0.1:11434",
    "model": "nomic-embed-text"
  }
}
```

### CLI cheat sheet
```bash
memorylite init                       # Create config & local SQLite database
memorylite import [--apply]           # Scan & migrate existing MCP client configs
memorylite add <id> -- <cmd...>       # Register a stdio MCP server
memorylite add <id> --url <url>       # Register an HTTP / SSE MCP server
memorylite remove <id>                # Remove an upstream server
memorylite list                       # List servers and cached tool counts
memorylite sync [serverId]            # Refresh cached tool schemas
memorylite serve [--transport http]   # Start the MCP proxy (stdio default)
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

## Development & Docs

```bash
npm run typecheck && npm run build && npm test && npm run bench
```

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for internals, [docs/BENCHMARKS.md](docs/BENCHMARKS.md) for benchmark methodology, [SECURITY.md](SECURITY.md) for the security model, and [CONTRIBUTING.md](CONTRIBUTING.md) to contribute.

## License

[MIT](LICENSE) © 2026 VeyFlux
