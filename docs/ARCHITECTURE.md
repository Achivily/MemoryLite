# MemoryLite Architecture

MemoryLite is a **local-first, zero-cloud unified MCP Proxy and Cognitive Memory Engine** engineered to eliminate the two biggest failure modes of AI coding agents:

1. **MCP Context Tax & Output Bloat** — connecting 5–10 MCP servers eagerly injects 20,000–400,000 tokens of JSON tool schemas before the first user prompt, while verbose tool outputs (CI logs, diffs, DB queries) rapidly saturate the remaining window.
2. **Cross-Session & Post-Compaction Amnesia** — coding agents repeatedly forget architectural decisions, project gotchas, and prior debugging findings across sessions and context compactions.

By sitting directly between the AI coding agent and all upstream MCP servers, MemoryLite collapses both problems into a single, sub-millisecond local SQLite plane.

---

## System Topology

```mermaid
flowchart LR
    Agent["AI Coding Agent\n(Claude Code / Cursor / Codex / Windsurf / Antigravity)"]
    Agent <-->|"MCP (Stdio or Streamable HTTP)\n6 Meta-Tools (~930 tokens)"| Server["MemoryLite MCP Gateway"]

    subgraph Core["MemoryLite Local Runtime (Zero Native C++ Deps)"]
        Server --> ToolSearch["Hybrid Tool Search\n(FTS5 + Vector + Usage Affinity)"]
        Server --> Policy["Policy & Safety Guard\n(allow / readonly / deny globs)"]
        Server --> Spill["Smart Output Spill Shield\n(> budget -> Artifact Memory)"]
        Server --> AutoCap["Passive Auto-Capture &\nJIT Recall Middleware"]
        Server --> MemEngine["Quad-Hybrid Memory Engine\n(BM25 + Vector + 2-Hop Graph + Decay)"]
        Server --> UpMgr["Lazy-Spawn Upstream Manager\n(Cold Cache + Idle TTL Reaper)"]

        ToolSearch --> DB[("SQLite WAL + FTS5\n(Node.js built-in node:sqlite)")]
        MemEngine --> DB
        Spill --> MemEngine
        AutoCap --> MemEngine
        UpMgr --> DB
    end

    UpMgr -.->|"Lazy Spawn on ml_invoke\nIdle Reap after TTL"| U1["Upstream MCP #1\n(GitHub / stdio)"]
    UpMgr -.->|"Lazy Spawn / HTTP"| U2["Upstream MCP #2\n(Postgres / stdio)"]
    UpMgr -.->|"Streamable HTTP / SSE"| U3["Upstream MCP #N\n(Linear / Remote HTTP)"]

    Studio["Local Web Studio (127.0.0.1)\nTelemetry · Search Lab · Graph"] --> DB
    Hooks["Lifecycle Hooks\n(SessionStart / PreCompact)"] --> MemEngine
```

---

## 1. Progressive MCP Proxy & Lazy-Spawn Orchestration

### 1.1 Fixed 6-Primitive Meta-Tool Surface
Regardless of whether you configure 20 or 500 upstream tools, MemoryLite exposes only **6 minimal meta-tools** (~930 tokens total) in `meta` mode:

| Primitive | Role | Context Cost |
| :--- | :--- | :--- |
| `ml_discover` | Hybrid search over cached upstream tools + automatic JIT recall of relevant historical memories | ~140 tokens |
| `ml_inspect` | Fetch compacted JSON schema + last successful argument pattern + tool-specific gotchas | ~120 tokens |
| `ml_invoke` | Policy-checked execution with lazy upstream spawn, Output Spill Shield, and passive auto-capture | ~130 tokens |
| `ml_recall` | 3-layer progressive memory retrieval (`index` → `timeline` → `full` + `excerpt_query`) under hard token budgets | ~210 tokens |
| `ml_remember` | Store structured memories (`decision`, `gotcha`, `fact`, `procedure`, `preference`, `task`) with redaction & supersession | ~185 tokens |
| `ml_session` | Generate `<400`-token anti-amnesia briefs, save pre-compaction checkpoints, inspect telemetry, or forget entries | ~145 tokens |

In `hybrid` mode (`--mode hybrid`), high-frequency tools can be explicitly pinned alongside the 6 meta-tools so zero discovery round-trip is needed for hot paths while keeping long-tail tools lazy.

### 1.2 Offline Catalog Caching & Idle Reaping
1. `memorylite sync` connects to each upstream server once, extracts tool schemas, strips redundant JSON Schema boilerplate (`$schema`, `examples`, verbose descriptions >140 chars), computes embeddings, and stores the catalog in SQLite (`tool_catalog`, `tool_catalog_fts`, `tool_vectors`).
2. Subsequent agent sessions start with **zero upstream subprocesses spawned**. `ml_discover` and `ml_inspect` run purely against local SQLite in ~1–2ms.
3. The first `ml_invoke` for a given server coalesces concurrent connection requests (single-flight), spawns or connects to the upstream transport (`stdio`, `Streamable HTTP`, or fallback `SSE`), and tracks `lastActiveAt`.
4. A background idle reaper automatically terminates idle upstream subprocesses after `idleTimeoutMs` (default 5 minutes), reclaiming local RAM.

---

## 2. Smart Output Spill Shield

Upstream MCP tools frequently return 20KB–200KB payloads (CI build logs, large git diffs, SQL dumps) that blow away an agent's context window in a single turn.

```mermaid
sequenceDiagram
    participant A as Coding Agent
    participant P as MemoryLite Proxy
    participant U as Upstream MCP
    participant M as SQLite Memory (FTS5)

    A->>P: ml_invoke("github__dump_ci_logs", {job_id: "99"})
    P->>U: callTool("dump_ci_logs")
    U-->>P: 73 KB raw CI log (~19,244 tokens)
    P->>P: Secret Redaction (scrub keys/passwords/JWTs)
    P->>M: Persist full artifact (kind="artifact", TTL 14d)
    P-->>A: Structured Preview (~446 tokens: Head + Error Lines + Tail + mem_id)
    A->>P: ml_recall(ids=["mem_xxx"], mode="full", excerpt_query="ECONNREFUSED")
    P->>M: Line-level excerpt search within max_tokens budget
    P-->>A: Exact failing line & surrounding context (~120 tokens)
```

---

## 3. Quad-Hybrid Local Memory Engine

MemoryLite combines four orthogonal retrieval signals inside a single embedded SQLite WAL file (`node:sqlite`, zero native compilation):

### 3.1 Code-Aware & CJK-Aware Tokenization
Standard SQLite FTS5 `unicode61` struggles with both `camelCase`/`snake_case` code identifiers and Chinese/Japanese/Korean text. MemoryLite preprocesses text into dedicated normalized FTS5 index columns (`title_tokens`, `body_tokens`, `tag_tokens`, `entity_tokens`):
- Splits `getUserAuthToken` → `getuserauthtoken get user auth token`
- Splits `order_payment_id` → `order_payment_id order payment id`
- Emits CJK bigrams/unigrams without external dictionaries (`库存扣减防超卖` → `库存 存扣 扣减 ...`)
- Escapes all user queries into safe FTS5 `MATCH` expressions to prevent syntax exceptions or operator injection.

### 3.2 Quad-Signal RRF + Cognitive Dynamics
For any query $q$, candidate memories are scored across four signals:

1. **BM25 Lexical Signal ($r_{\text{bm25}}$)**: Field-weighted FTS5 BM25 (`title: 4.0`, `tags: 3.0`, `entities: 2.5`, `body: 1.5`).
2. **Dense Vector Signal ($r_{\text{vec}}, \text{sim}$)**: Pluggable embedding engine. Defaults to a zero-dependency **512-dim signed feature-hashing embedder** (tokens + stems + char 3-grams + phrase bigrams), with drop-in upgrade support for **Ollama** (`nomic-embed-text`, `bge-m3`) or any **OpenAI-compatible** endpoint. Noise-floor gated at $\text{sim} \ge 0.18$ and similarity-modulated.
3. **2-Hop Knowledge Graph Spreading Activation ($r_{\text{graph}}$)**: Deterministic entity extraction links files, symbols, errors, tools, and concepts (`entities`, `memory_entities`, `entity_edges`). Query terms activate seed entities and propagate activation across weighted edges up to 2 hops, recalling causally linked memories that share zero literal keywords with the query.
4. **Cognitive Dynamics Multiplier**:
   $$\text{Score}(m) = \text{RRF}_{\text{quad}}(m) \times (0.7 + 0.3 \cdot e^{-\lambda_k \cdot \Delta t}) \times (1 + \min(0.35, 0.12\ln(1 + \text{hits}))) \times M_{\text{imp}} \times M_{\text{scope}} \times M_{\text{sup}}$$
   - **Kind-specific Ebbinghaus half-life**: `preference` (365d), `decision` (180d), `gotcha` (150d), `procedure` (120d), `fact` (90d), `observation` (14d), `artifact` (7d).
   - **ACT-R Access Reinforcement**: frequently useful memories resist decay.
   - **Bi-Temporal Supersession**: memories replaced via `supersedes` are excluded by default and penalized by $0.15\times$ even in historical audit queries.

### 3.3 3-Layer Progressive Disclosure
- **Layer 0 (`index`)**: Compact cards (~25 tokens/item) with ID, kind, title, short summary, score, and signal breakdown.
- **Layer 1 (`timeline`)**: Chronological causal window around a pivot `around_id`.
- **Layer 2 (`full`)**: Exact record expansion by `ids`, with `excerpt_query` windowing and strict `max_tokens` enforcement.

---

## 4. Security & Local-First Guarantees

- **100% Local by Default**: All configs, SQLite databases, embeddings, and telemetry live under `~/.memorylite/`. No cloud account, telemetry phone-home, or Docker containers required.
- **Automatic Secret Redaction**: Regex + structural field scrubbing removes OpenAI/Anthropic/GitHub/AWS/Slack/Google keys, JWTs, PEM private keys, Bearer headers, and database URI passwords **before** persistence.
- **Tool Policy Guard**: Supports server-level `readonly` enforcement (checking MCP `readOnlyHint`/`destructiveHint` + verb classification), `deny` policies, and global glob `denyPatterns`.
- **Loopback-Only Studio**: The embedded Web Studio binds exclusively to `127.0.0.1` by default and escapes all dynamic values before rendering.
