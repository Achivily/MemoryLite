# Security Policy

## Local-First Security Model

MemoryLite is designed as a **local-first** MCP gateway and memory engine:

- **Loopback-Only by Default**: Both the optional Streamable HTTP MCP proxy (`127.0.0.1:3847`) and the embedded Web Studio (`127.0.0.1:3848`) bind to loopback only, enforce `Host`/`Origin` validation to mitigate DNS rebinding, and require explicit bearer authentication before binding to non-loopback interfaces.
- **Secret Redaction Before Persistence**: API keys, GitHub tokens, AWS keys, JWTs, PEM private keys, Authorization headers, and database URI passwords are automatically scrubbed before writing memories, artifacts, or auto-captured tool observations to SQLite.
- **Owner-Only Config Permissions**: Configuration files and migration backups are written atomically with `0600` permissions inside `0700` directories.
- **Tool Policy Guard**: Supports global glob `denyPatterns` and server-level `readonly` enforcement to block accidental destructive mutations.

## Reporting a Vulnerability

If you discover a security vulnerability in MemoryLite:

1. **Please do not open a public GitHub issue** with exploit details.
2. Report it privately via GitHub Security Advisories (`Security` → `Report a vulnerability`) on `Achivily/MemoryLite`.
3. Include reproduction steps, affected version, and suggested mitigation if available.

We aim to acknowledge reports within 48 hours and release a fix promptly.
