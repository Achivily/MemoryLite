import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { MemoryKind, MemoryScope } from '../types.js';
import type { MemoryLiteRuntime } from '../proxy/server.js';
import { VALID_MEMORY_KINDS, VALID_MEMORY_SCOPES } from '../utils/text.js';

const MAX_BODY_BYTES = 1024 * 1024;

class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        req.off('data', onData);
        req.resume();
        reject(new HttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new HttpError(400, 'JSON payload must be an object'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new HttpError(400, 'Invalid JSON payload'));
      }
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

const COMMON_SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

function htmlSecurityHeaders(scriptNonce: string): Record<string, string> {
  return {
    ...COMMON_SECURITY_HEADERS,
    'Content-Security-Policy':
      `default-src 'self'; script-src 'nonce-${scriptNonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'`,
  };
}

function normalizeLoopbackBindHost(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (trimmed === 'localhost' || trimmed === '127.0.0.1') {
    return '127.0.0.1';
  }
  if (trimmed === '::1') {
    return '::1';
  }
  throw new Error(
    `MemoryLite Web Studio only supports loopback hosts (127.0.0.1, localhost, ::1). Refused bind host "${rawHost}".`
  );
}

function jsonSecurityHeaders(): Record<string, string> {
  return {
    ...COMMON_SECURITY_HEADERS,
    'Content-Security-Policy':
      "default-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...jsonSecurityHeaders(),
  });
  res.end(JSON.stringify(body));
}

function escapeHtmlAttribute(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]!);
}

function parseHostHeader(hostHeader: string | undefined): { hostname: string; port?: string } | null {
  if (!hostHeader) return null;
  const value = hostHeader.trim();
  const v6 = /^\[([0-9a-fA-F:]+)\](?::(\d{1,5}))?$/.exec(value);
  if (v6) {
    return { hostname: `[${v6[1]!.toLowerCase()}]`, port: v6[2] };
  }
  const m = /^([^:/\s]+)(?::(\d{1,5}))?$/.exec(value);
  if (!m) return null;
  return { hostname: m[1]!.toLowerCase(), port: m[2] };
}

function isAllowedLoopbackHost(hostHeader: string | undefined): boolean {
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return false;
  if (parsed.port !== undefined) {
    const p = Number(parsed.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return false;
  }
  return (
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '[::1]'
  );
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]';
}

function isAllowedOrigin(originHeader: string, hostHeader: string | undefined): boolean {
  try {
    const originUrl = new URL(originHeader);
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
    const originHostname = originUrl.hostname.toLowerCase();
    if (!isLoopbackHostname(originHostname)) return false;
    const requestHost = parseHostHeader(hostHeader);
    if (!requestHost) return false;
    if (requestHost.hostname !== originHostname) return false;
    const originPort = originUrl.port || (originUrl.protocol === 'https:' ? '443' : '80');
    const requestPort = requestHost.port ?? '80';
    return originPort === requestPort;
  } catch {
    return false;
  }
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isWriteMethod(method: string | undefined): boolean {
  return method === 'POST' || method === 'DELETE' || method === 'PUT' || method === 'PATCH';
}

function formatHostForUrl(host: string): string {
  if (host.includes(':') && !host.startsWith('[')) {
    return `[${host}]`;
  }
  return host;
}

export function renderDashboardHtml(csrfToken = '', scriptNonce = ''): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="ml-csrf" content="${escapeHtmlAttribute(csrfToken)}" />
  <title>MemoryLite Studio — Local-First MCP Proxy & Memory Engine</title>
  <style>
    :root {
      --bg: #09090b;
      --surface: #111114;
      --surface-2: #18181c;
      --border: #26262c;
      --text: #f4f4f6;
      --muted: #9393a0;
      --accent: #10b981;
      --accent-soft: rgba(16, 185, 129, 0.14);
      --blue: #38bdf8;
      --amber: #f59e0b;
      --rose: #f43f5e;
      --violet: #a78bfa;
      --radius: 10px;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 20;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 24px;
      background: rgba(9, 9, 11, 0.88);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      font-weight: 600;
      letter-spacing: -0.02em;
      font-size: 15px;
    }
    .brand-dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: var(--accent);
      box-shadow: 0 0 12px var(--accent);
    }
    .badge {
      font-family: var(--mono);
      font-size: 11px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--muted);
    }
    .badge.live {
      color: var(--accent);
      border-color: rgba(16, 185, 129, 0.35);
      background: var(--accent-soft);
    }
    .tabs {
      display: flex;
      gap: 6px;
    }
    .tab-btn {
      background: transparent;
      border: 1px solid transparent;
      color: var(--muted);
      padding: 6px 12px;
      border-radius: 7px;
      cursor: pointer;
      font-size: 13px;
      font-weight: 500;
      transition: all 0.15s ease;
    }
    .tab-btn:hover { color: var(--text); background: var(--surface); }
    .tab-btn.active {
      color: var(--text);
      background: var(--surface-2);
      border-color: var(--border);
    }
    main {
      max-width: 1280px;
      margin: 0 auto;
      padding: 22px 24px 48px;
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px;
    }
    .kpi-label {
      color: var(--muted);
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .kpi-value {
      font-size: 26px;
      font-weight: 700;
      letter-spacing: -0.03em;
      margin-top: 6px;
      font-family: var(--mono);
    }
    .kpi-sub {
      color: var(--muted);
      font-size: 12px;
      margin-top: 4px;
    }
    .green { color: var(--accent); }
    .blue { color: var(--blue); }
    .amber { color: var(--amber); }
    .violet { color: var(--violet); }
    .panel { display: none; }
    .panel.active { display: block; }
    .grid-2 {
      display: grid;
      grid-template-columns: 1.2fr 1fr;
      gap: 16px;
    }
    @media (max-width: 900px) {
      .grid-2 { grid-template-columns: 1fr; }
    }
    h2 {
      margin: 0 0 12px;
      font-size: 14px;
      font-weight: 600;
      color: var(--text);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    th, td {
      text-align: left;
      padding: 9px 10px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th {
      color: var(--muted);
      font-weight: 500;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .mono { font-family: var(--mono); font-size: 12px; }
    .bar-row { margin-bottom: 12px; }
    .bar-head { display: flex; justify-content: space-between; font-size: 12px; margin-bottom: 5px; }
    .bar-track {
      height: 8px;
      background: var(--surface-2);
      border-radius: 999px;
      overflow: hidden;
    }
    .bar-fill { height: 100%; border-radius: 999px; transition: width 0.3s ease; }
    .search-bar {
      display: flex;
      gap: 8px;
      margin-bottom: 14px;
    }
    input, select, textarea {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 8px 11px;
      font-family: inherit;
      font-size: 13px;
      outline: none;
    }
    input:focus, select:focus, textarea:focus { border-color: var(--accent); }
    .search-bar input { flex: 1; }
    button.primary {
      background: var(--accent);
      color: #03150e;
      font-weight: 600;
      border: none;
      border-radius: 7px;
      padding: 8px 14px;
      cursor: pointer;
    }
    button.ghost {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 5px 10px;
      cursor: pointer;
      font-size: 12px;
    }
    button.danger {
      background: rgba(244, 63, 94, 0.14);
      color: var(--rose);
      border: 1px solid rgba(244, 63, 94, 0.35);
      border-radius: 6px;
      padding: 4px 8px;
      cursor: pointer;
      font-size: 11px;
    }
    .mem-item {
      border: 1px solid var(--border);
      background: var(--surface-2);
      border-radius: 8px;
      padding: 12px;
      margin-bottom: 10px;
    }
    .mem-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 6px;
    }
    .mem-title { font-weight: 600; font-size: 13.5px; }
    .mem-summary { color: var(--muted); font-size: 12.5px; margin: 4px 0 8px; white-space: pre-wrap; }
    .signals { display: flex; gap: 10px; flex-wrap: wrap; font-family: var(--mono); font-size: 11px; color: var(--muted); }
    .pill {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 5px;
      font-size: 11px;
      font-family: var(--mono);
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid var(--border);
      color: var(--text);
    }
    .pill.gotcha { color: var(--rose); border-color: rgba(244, 63, 94, 0.35); }
    .pill.decision { color: var(--blue); border-color: rgba(56, 189, 248, 0.35); }
    .pill.checkpoint { color: var(--amber); border-color: rgba(245, 158, 11, 0.35); }
    .pill.artifact { color: var(--violet); border-color: rgba(167, 139, 250, 0.35); }
    #graph-svg {
      width: 100%;
      height: 520px;
      background: radial-gradient(circle at center, #141419 0%, #0b0b0e 100%);
      border: 1px solid var(--border);
      border-radius: var(--radius);
    }
    .empty { color: var(--muted); text-align: center; padding: 32px 12px; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span class="brand-dot"></span>
      <span>MemoryLite Studio</span>
      <span class="badge live" id="project-badge">loading...</span>
    </div>
    <nav class="tabs">
      <button class="tab-btn active" data-tab="overview">Overview</button>
      <button class="tab-btn" data-tab="memory">Memory Lab</button>
      <button class="tab-btn" data-tab="tools">Tool Catalog</button>
      <button class="tab-btn" data-tab="graph">Knowledge Graph</button>
    </nav>
  </header>

  <main>
    <section class="kpi-grid">
      <div class="card">
        <div class="kpi-label">Total Tokens Saved</div>
        <div class="kpi-value green" id="kpi-saved">0</div>
        <div class="kpi-sub" id="kpi-saved-sub">Schema + Spill + Recall</div>
      </div>
      <div class="card">
        <div class="kpi-label">Schema Compression</div>
        <div class="kpi-value blue" id="kpi-ratio">0%</div>
        <div class="kpi-sub" id="kpi-ratio-sub">Baseline vs 6 Meta-Tools</div>
      </div>
      <div class="card">
        <div class="kpi-label">Indexed Upstream Tools</div>
        <div class="kpi-value" id="kpi-tools">0</div>
        <div class="kpi-sub" id="kpi-upstreams">0 upstream servers</div>
      </div>
      <div class="card">
        <div class="kpi-label">Local Memories</div>
        <div class="kpi-value amber" id="kpi-memories">0</div>
        <div class="kpi-sub" id="kpi-captures">0 auto-captured</div>
      </div>
      <div class="card">
        <div class="kpi-label">Knowledge Graph</div>
        <div class="kpi-value violet" id="kpi-graph">0</div>
        <div class="kpi-sub" id="kpi-edges">0 relations</div>
      </div>
    </section>

    <section id="panel-overview" class="panel active">
      <div class="grid-2">
        <div class="card">
          <h2>Token Savings Breakdown <button class="ghost" id="btn-refresh">Refresh</button></h2>
          <div id="savings-bars"></div>
          <h2 style="margin-top:20px">Recent Telemetry Events</h2>
          <div style="max-height:280px;overflow:auto">
            <table>
              <thead><tr><th>Event</th><th>Tool / Scope</th><th>Saved</th><th>Latency</th></tr></thead>
              <tbody id="telemetry-body"></tbody>
            </table>
          </div>
        </div>
        <div class="card">
          <h2>Upstream MCP Servers (Lazy Spawn)</h2>
          <table>
            <thead><tr><th>Server</th><th>State</th><th>Tools</th><th>Spawns</th></tr></thead>
            <tbody id="upstreams-body"></tbody>
          </table>
        </div>
      </div>
    </section>

    <section id="panel-memory" class="panel">
      <div class="grid-2">
        <div class="card">
          <h2>Quad-Hybrid Memory Search</h2>
          <div class="search-bar">
            <input id="mem-query" placeholder="Search code symbols, Chinese/English concepts, errors..." />
            <select id="mem-mode">
              <option value="index">L0 Index</option>
              <option value="full">L2 Full</option>
            </select>
            <button class="primary" id="btn-search-mem">Recall</button>
          </div>
          <div id="mem-meta" class="kpi-sub" style="margin-bottom:10px"></div>
          <div id="mem-results"></div>
        </div>
        <div class="card">
          <h2>Add Memory</h2>
          <div style="display:flex;flex-direction:column;gap:10px">
            <input id="new-title" placeholder="Short title (optional)" />
            <div style="display:flex;gap:8px">
              <select id="new-kind" style="flex:1">
                <option value="decision">decision</option>
                <option value="gotcha">gotcha</option>
                <option value="fact">fact</option>
                <option value="procedure">procedure</option>
                <option value="preference">preference</option>
                <option value="task">task</option>
              </select>
              <select id="new-scope" style="flex:1">
                <option value="project">project</option>
                <option value="branch">branch</option>
                <option value="global">global</option>
              </select>
            </div>
            <input id="new-tags" placeholder="Tags comma-separated (e.g. auth, sqlite, perf)" />
            <textarea id="new-content" rows="6" placeholder="Write decision, gotcha, or architecture fact... Secrets are auto-redacted."></textarea>
            <button class="primary" id="btn-save-mem">Save to Local SQLite</button>
            <div id="save-status" class="kpi-sub"></div>
          </div>
        </div>
      </div>
    </section>

    <section id="panel-tools" class="panel">
      <div class="card">
        <h2>Proxied Tool Catalog</h2>
        <div class="search-bar">
          <input id="tool-query" placeholder="Test hybrid tool discovery (e.g. github pull request, sql query, 文件搜索)..." />
          <button class="primary" id="btn-search-tools">Discover</button>
        </div>
        <table>
          <thead><tr><th>Qualified Name</th><th>Server</th><th>Description</th><th>Raw Tokens</th><th>Read-Only</th></tr></thead>
          <tbody id="tools-body"></tbody>
        </table>
      </div>
    </section>

    <section id="panel-graph" class="panel">
      <div class="card">
        <h2>Local Entity-Relation Knowledge Graph <span class="kpi-sub" id="graph-legend">file · symbol · tool · error · concept</span></h2>
        <svg id="graph-svg" viewBox="0 0 960 520"></svg>
      </div>
    </section>
  </main>

  <script nonce="${escapeHtmlAttribute(scriptNonce)}">
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const fmt = (n) => Number(n ?? 0).toLocaleString();
    const csrfToken = document.querySelector('meta[name="ml-csrf"]')?.getAttribute('content') || '';

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById('panel-' + btn.dataset.tab).classList.add('active');
        if (btn.dataset.tab === 'graph') loadGraph();
        if (btn.dataset.tab === 'tools') loadTools();
        if (btn.dataset.tab === 'memory') runRecall();
      });
    });

    async function loadSummary() {
      const res = await fetch('/api/summary');
      const data = await res.json();
      const t = data.telemetry;
      document.getElementById('project-badge').textContent = data.project.projectName + ' @ ' + data.project.branch;
      document.getElementById('kpi-saved').textContent = fmt(t.totalTokensSaved);
      document.getElementById('kpi-saved-sub').textContent = 'Spills: ' + t.outputSpillCount + ' · Recalls saved: ' + fmt(t.totalRecallTokensSaved);
      document.getElementById('kpi-ratio').textContent = (t.schemaCompressionRatio * 100).toFixed(1) + '%';
      document.getElementById('kpi-ratio-sub').textContent = fmt(t.baselineSchemaTokens) + ' -> ' + fmt(t.proxySchemaTokens) + ' tok';
      document.getElementById('kpi-tools').textContent = fmt(t.catalogToolCount);
      document.getElementById('kpi-upstreams').textContent = t.upstreamCount + ' upstream servers';
      document.getElementById('kpi-memories').textContent = fmt(t.memoryCount);
      document.getElementById('kpi-captures').textContent = t.autoCaptureCount + ' auto-captured';
      document.getElementById('kpi-graph').textContent = fmt(t.entityCount);
      document.getElementById('kpi-edges').textContent = fmt(t.edgeCount) + ' relations';

      const maxVal = Math.max(1, t.totalSchemaTokensSaved, t.totalOutputTokensSaved, t.totalRecallTokensSaved);
      const bars = [
        { label: 'Progressive Schema Proxy', val: t.totalSchemaTokensSaved, color: 'var(--accent)' },
        { label: 'Output Spill Shield', val: t.totalOutputTokensSaved, color: 'var(--blue)' },
        { label: '3-Layer Recall Budget', val: t.totalRecallTokensSaved, color: 'var(--violet)' },
      ];
      document.getElementById('savings-bars').innerHTML = bars.map((b) =>
        '<div class="bar-row"><div class="bar-head"><span>' + esc(b.label) + '</span><span class="mono">' + fmt(b.val) + ' tokens</span></div>' +
        '<div class="bar-track"><div class="bar-fill" style="width:' + Math.max(2, (b.val / maxVal) * 100).toFixed(1) + '%;background:' + b.color + '"></div></div></div>'
      ).join('');

      const upBody = document.getElementById('upstreams-body');
      upBody.innerHTML = data.upstreams.length === 0
        ? '<tr><td colspan="4" class="empty">No upstreams configured yet. Run <code>memorylite add</code> or <code>memorylite import</code>.</td></tr>'
        : data.upstreams.map((u) =>
            '<tr><td class="mono">' + esc(u.id) + '</td><td><span class="pill">' + esc(u.state) + '</span></td>' +
            '<td class="mono">' + u.cachedToolCount + '</td><td class="mono">' + u.spawnCount + '</td></tr>'
          ).join('');

      const telBody = document.getElementById('telemetry-body');
      telBody.innerHTML = data.recentTelemetry.length === 0
        ? '<tr><td colspan="4" class="empty">No telemetry events yet.</td></tr>'
        : data.recentTelemetry.map((ev) =>
            '<tr><td class="mono">' + esc(ev.eventType) + '</td><td class="mono">' + esc(ev.toolName || ev.serverId || ev.projectId) + '</td>' +
            '<td class="mono green">' + (ev.tokensSaved > 0 ? '+' + fmt(ev.tokensSaved) : '-') + '</td>' +
            '<td class="mono">' + (ev.latencyMs ? ev.latencyMs.toFixed(1) + 'ms' : '-') + '</td></tr>'
          ).join('');
    }

    async function runRecall() {
      const q = document.getElementById('mem-query').value.trim();
      const mode = document.getElementById('mem-mode').value;
      const res = await fetch('/api/recall?q=' + encodeURIComponent(q) + '&mode=' + encodeURIComponent(mode));
      const data = await res.json();
      document.getElementById('mem-meta').textContent =
        'Mode: ' + data.mode + ' · Returned ' + data.returnedCount + '/' + data.totalFound + ' · ~' + data.estimatedTokens + ' tokens (saved ' + data.savedTokens + ')';
      const box = document.getElementById('mem-results');
      if (!data.items || data.items.length === 0) {
        box.innerHTML = '<div class="empty">No matching memories found.</div>';
        return;
      }
      box.innerHTML = data.items.map((item) => {
        const body = item.content || item.summary || '';
        const sig = item.signals ? 'BM25:' + item.signals.bm25 + ' · Vec:' + item.signals.vector + ' · Graph:' + item.signals.graph + ' · Rec:' + item.signals.recency : '';
        return '<div class="mem-item"><div class="mem-top"><div><span class="pill ' + esc(item.kind) + '">' + esc(item.kind) + '</span> ' +
          '<span class="mem-title">' + esc(item.title) + '</span></div>' +
          '<div><span class="mono" style="margin-right:8px;color:var(--muted)">' + esc(item.id) + '</span>' +
          '<button class="danger" type="button" data-delete-id="' + esc(item.id) + '">Forget</button></div></div>' +
          '<div class="mem-summary">' + esc(body) + '</div>' +
          '<div class="signals"><span>scope:' + esc(item.scope) + '</span><span>tokens:' + item.tokenCount + '</span>' +
          (item.score !== undefined ? '<span>score:' + item.score + '</span>' : '') +
          (sig ? '<span>' + esc(sig) + '</span>' : '') + '</div></div>';
      }).join('');
    }

    async function deleteMemory(id) {
      await fetch('/api/memories/' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { 'X-MemoryLite-Token': csrfToken },
      });
      loadSummary();
      runRecall();
    }

    document.getElementById('mem-results').addEventListener('click', (e) => {
      const target = e.target instanceof Element ? e.target.closest('button.danger[data-delete-id]') : null;
      const id = target?.dataset?.deleteId;
      if (!id) return;
      void deleteMemory(id);
    });

    async function loadTools() {
      const q = document.getElementById('tool-query').value.trim();
      const res = await fetch('/api/tools?q=' + encodeURIComponent(q));
      const data = await res.json();
      const tbody = document.getElementById('tools-body');
      tbody.innerHTML = data.tools.length === 0
        ? '<tr><td colspan="5" class="empty">No indexed tools. Run <code>memorylite sync</code>.</td></tr>'
        : data.tools.map((t) =>
            '<tr><td class="mono">' + esc(t.qualifiedName) + '</td><td><span class="pill">' + esc(t.serverId) + '</span></td>' +
            '<td>' + esc(t.description) + '</td><td class="mono">' + fmt(t.rawTokens) + '</td>' +
            '<td class="mono">' + (t.readOnly ? 'yes' : 'no') + '</td></tr>'
          ).join('');
    }

    async function loadGraph() {
      const res = await fetch('/api/graph');
      const data = await res.json();
      const svg = document.getElementById('graph-svg');
      if (!data.nodes || data.nodes.length === 0) {
        svg.innerHTML = '<text x="480" y="260" text-anchor="middle" fill="#9393a0" font-size="14">No entities in graph yet. Save memories or invoke tools to grow the graph.</text>';
        return;
      }
      const colors = { file: '#38bdf8', symbol: '#10b981', tool: '#f59e0b', error: '#f43f5e', package: '#a78bfa', concept: '#e4e4e7' };
      const cx = 480, cy = 260, r = Math.min(200, 90 + data.nodes.length * 4);
      const pos = new Map();
      data.nodes.forEach((n, i) => {
        const angle = (i / data.nodes.length) * Math.PI * 2 - Math.PI / 2;
        const ring = i % 2 === 0 ? r : r * 0.62;
        pos.set(n.id, { x: cx + Math.cos(angle) * ring, y: cy + Math.sin(angle) * ring, node: n });
      });
      const edgeSvg = data.edges.map((e) => {
        const a = pos.get(e.sourceId), b = pos.get(e.targetId);
        if (!a || !b) return '';
        return '<line x1="' + a.x.toFixed(1) + '" y1="' + a.y.toFixed(1) + '" x2="' + b.x.toFixed(1) + '" y2="' + b.y.toFixed(1) + '" stroke="rgba(160,160,180,0.22)" stroke-width="' + Math.min(3, 1 + e.weight * 0.35).toFixed(1) + '" />';
      }).join('');
      const nodeSvg = data.nodes.map((n) => {
        const p = pos.get(n.id);
        const fill = colors[n.entityType] || '#e4e4e7';
        const rad = Math.min(14, 6 + Math.log1p(n.mentionCount) * 3);
        return '<g><circle cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="' + rad.toFixed(1) + '" fill="' + fill + '" fill-opacity="0.9" />' +
          '<text x="' + p.x.toFixed(1) + '" y="' + (p.y + rad + 13).toFixed(1) + '" text-anchor="middle" fill="#d4d4dc" font-size="11" font-family="ui-monospace, monospace">' + esc(n.name.slice(0, 22)) + '</text></g>';
      }).join('');
      svg.innerHTML = edgeSvg + nodeSvg;
    }

    document.getElementById('btn-refresh').addEventListener('click', loadSummary);
    document.getElementById('btn-search-mem').addEventListener('click', runRecall);
    document.getElementById('mem-query').addEventListener('keydown', (e) => { if (e.key === 'Enter') runRecall(); });
    document.getElementById('btn-search-tools').addEventListener('click', loadTools);
    document.getElementById('tool-query').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadTools(); });
    document.getElementById('btn-save-mem').addEventListener('click', async () => {
      const content = document.getElementById('new-content').value.trim();
      if (!content) return;
      const body = {
        title: document.getElementById('new-title').value.trim() || undefined,
        kind: document.getElementById('new-kind').value,
        scope: document.getElementById('new-scope').value,
        tags: document.getElementById('new-tags').value.split(',').map((s) => s.trim()).filter(Boolean),
        content,
      };
      const res = await fetch('/api/remember', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-MemoryLite-Token': csrfToken },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      document.getElementById('save-status').textContent = 'Saved ' + data.memory.id + ' (' + data.action + ')';
      document.getElementById('new-content').value = '';
      document.getElementById('new-title').value = '';
      loadSummary();
      runRecall();
    });

    loadSummary();
  </script>
</body>
</html>`;
}

export async function startDashboardServer(
  runtime: MemoryLiteRuntime,
  options: { host?: string; port?: number } = {}
): Promise<{ server: http.Server; url: string; csrfToken: string; close: () => Promise<void> }> {
  const host = normalizeLoopbackBindHost(options.host ?? '127.0.0.1');
  const port = options.port ?? 3848;
  const csrfToken = randomBytes(32).toString('hex');

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedLoopbackHost(req.headers.host)) {
        sendJson(res, 403, { error: 'Forbidden host' });
        return;
      }

      if (req.headers.origin !== undefined && !isAllowedOrigin(req.headers.origin, req.headers.host)) {
        sendJson(res, 403, { error: 'Forbidden origin' });
        return;
      }

      if (isWriteMethod(req.method)) {
        const tokenHeader = req.headers['x-memorylite-token'];
        if (typeof tokenHeader !== 'string' || !tokensEqual(tokenHeader, csrfToken)) {
          sendJson(res, 403, { error: 'Invalid or missing CSRF token' });
          return;
        }
      }

      let url: URL;
      try {
        url = new URL(req.url ?? '/', `http://${formatHostForUrl(host)}:${port}`);
      } catch {
        sendJson(res, 400, { error: 'Invalid request URL' });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/') {
        const requestNonce = randomBytes(16).toString('base64');
        const pageHtml = renderDashboardHtml(csrfToken, requestNonce);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          ...htmlSecurityHeaders(requestNonce),
        });
        res.end(pageHtml);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/summary') {
        const telemetry = runtime.db.getTelemetrySummary(
          runtime.metaToolsTokenCost,
          Object.keys(runtime.config.upstreams).length
        );
        sendJson(res, 200, {
          project: runtime.project,
          telemetry,
          upstreams: runtime.upstreams.listStatuses(),
          recentTelemetry: runtime.db.getRecentTelemetry(30),
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/recall') {
        const q = url.searchParams.get('q') ?? undefined;
        const modeParam = url.searchParams.get('mode') ?? 'index';
        if (modeParam !== 'index' && modeParam !== 'full') {
          sendJson(res, 400, { error: 'Invalid mode: expected "index" or "full"' });
          return;
        }
        const mode: 'index' | 'full' = modeParam;
        const limit = Number(url.searchParams.get('limit') ?? 15);
        const result = await runtime.memory.recall({
          query: q,
          mode,
          limit: Number.isFinite(limit) ? limit : 15,
        });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/remember') {
        const contentType = req.headers['content-type'];
        if (
          typeof contentType !== 'string' ||
          !contentType.toLowerCase().includes('application/json')
        ) {
          sendJson(res, 415, { error: 'Content-Type must be application/json' });
          return;
        }

        const body = await readJsonBody(req);
        const content = typeof body.content === 'string' ? body.content : '';
        if (!content.trim()) {
          sendJson(res, 400, { error: 'content is required' });
          return;
        }

        let kind: MemoryKind | undefined;
        if (body.kind !== undefined) {
          if (typeof body.kind !== 'string' || !VALID_MEMORY_KINDS.has(body.kind as MemoryKind)) {
            sendJson(res, 400, { error: 'Invalid kind' });
            return;
          }
          kind = body.kind as MemoryKind;
        }

        let scope: MemoryScope | undefined;
        if (body.scope !== undefined) {
          if (
            typeof body.scope !== 'string' ||
            !VALID_MEMORY_SCOPES.has(body.scope as MemoryScope)
          ) {
            sendJson(res, 400, { error: 'Invalid scope' });
            return;
          }
          scope = body.scope as MemoryScope;
        }

        const saved = await runtime.memory.remember({
          content,
          title: typeof body.title === 'string' ? body.title : undefined,
          kind,
          scope,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
        });
        sendJson(res, 201, saved);
        return;
      }

      if (req.method === 'DELETE' && url.pathname.startsWith('/api/memories/')) {
        let id: string;
        try {
          id = decodeURIComponent(url.pathname.slice('/api/memories/'.length));
        } catch (err) {
          if (err instanceof URIError) {
            sendJson(res, 400, { error: 'Invalid memory id encoding' });
            return;
          }
          throw err;
        }
        const deleted = await runtime.memory.forget({ ids: [id] });
        sendJson(res, 200, deleted);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/tools') {
        const q = url.searchParams.get('q') ?? '';
        const tools = await runtime.toolSearch.search({ query: q, limit: 30 });
        sendJson(res, 200, { tools });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/graph') {
        const snapshot = runtime.db.getGraphSnapshot(runtime.project.projectId, 60);
        sendJson(res, 200, snapshot);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      sendJson(res, 500, { error: 'Internal server error' });
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://${formatHostForUrl(host)}:${actualPort}`;

  return {
    server,
    url,
    csrfToken,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
