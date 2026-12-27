# Contributing to MemoryLite

Thank you for your interest in making **MemoryLite** the fastest, safest local-first MCP proxy and memory engine for AI coding agents!

## Prerequisites

- **Node.js >= 22.13.0** (uses built-in `node:sqlite` WAL + FTS5; zero native C++ compilation required)
- **npm** (or pnpm)

## Local Development Workflow

```bash
git clone https://github.com/Achivily/MemoryLite.git
cd MemoryLite
npm install
npm run typecheck
npm run build
npm test
npm run bench
```

## Architecture & Coding Standards

- **Strict TypeScript ESM**: Keep `strict: true` and `noUncheckedIndexedAccess: true` clean with zero warnings.
- **Minimal Runtime Dependencies**: Core runtime depends only on `@modelcontextprotocol/sdk` and `zod`. Avoid adding native binary dependencies or heavy frameworks.
- **Security by Default**:
  - Always redact secrets **before** truncating or persisting text.
  - Validate runtime enums, URLs (`http:` / `https:`), and filesystem boundaries.
  - Never expose unauthenticated non-loopback HTTP servers.
- **Measured Benchmarks Only**: Any optimization claim should be backed by `npm run bench` output.

## Submitting Pull Requests

1. Create a focused branch (`feat/...`, `fix/...`, `perf/...`).
2. Add unit or end-to-end tests covering your changes under `tests/`.
3. Ensure `npm run typecheck && npm run build && npm test && npm run bench` all pass.
4. Open a pull request with a clear summary and benchmark impact if applicable.
