/**
 * Tail Consumer Worker
 *
 * A Cloudflare Tail Worker (https://developers.cloudflare.com/workers/observability/logs/tail-workers/).
 * Producer Workers that list this worker under `tail_consumers` stream their
 * execution traces here via the `tail()` handler. We keep only the traces that
 * represent a failure — an `exception` outcome, a thrown exception, or an
 * error/warn console log — and persist them to R2 so they can be browsed in the
 * built-in dashboard long after the live `wrangler tail` session has ended.
 *
 * Producers currently wired up: handsfree-tenant-router, tenant-worker-template,
 * and the per-tenant dispatch workers (tenant-<id>) — see deploy-tenant.ts.
 *
 * Routes (fetch handler):
 *   GET /                       -> error dashboard UI
 *   GET /dashboard              -> error dashboard UI
 *   GET /api/errors/recent      -> recent stored errors (?limit=, ?date=)
 *   GET /api/errors/dashboard   -> summary stats + recent errors
 *   GET /api/errors/script/:name-> errors for a single producer script
 *   GET /health                 -> health probe
 */

interface Env {
  TAIL_ERRORS: R2Bucket;
  ENVIRONMENT: string;
  // Optional bearer/query token. When set, the dashboard + API require it.
  DASHBOARD_TOKEN?: string;
  // Optional alerting (set via `wrangler secret put`).
  SLACK_WEBHOOK_URL?: string;
}

// ---- Cloudflare trace event shape (subset we rely on) ----
// Full type is `TraceItem` from @cloudflare/workers-types; we declare the
// fields we read so the handler stays self-describing.
interface TraceLog {
  level: string; // 'log' | 'info' | 'warn' | 'error' | 'debug'
  message: unknown[];
  timestamp: number;
}
interface TraceException {
  name: string;
  message: string;
  timestamp: number;
}
interface TraceRequest {
  url?: string;
  method?: string;
  cf?: { colo?: string; country?: string };
  headers?: Record<string, string>;
}
interface TraceEvent {
  scriptName?: string;
  outcome: string; // 'ok' | 'exception' | 'exceededCpu' | 'canceled' | ...
  eventTimestamp?: number;
  event?: { request?: TraceRequest } | null;
  logs: TraceLog[];
  exceptions: TraceException[];
}

// ---- Stored record shape (what the dashboard reads back) ----
interface StoredError {
  id: string;
  scriptName: string;
  tenantId: string | null;
  outcome: string;
  eventTimestamp: number;
  receivedAt: string;
  request: { url: string | null; method: string | null; colo: string | null; country: string | null };
  exceptions: TraceException[];
  // error/warn console logs only, flattened to strings
  logs: { level: string; message: string; timestamp: number }[];
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

// A trace is worth keeping if the invocation failed, threw, or logged at
// warn/error level. Successful, quiet invocations are discarded so R2 only
// holds signal.
function isFailure(event: TraceEvent): boolean {
  if (event.outcome && event.outcome !== 'ok') return true;
  if (event.exceptions && event.exceptions.length > 0) return true;
  if (event.logs && event.logs.some((l) => l.level === 'error' || l.level === 'warn')) return true;
  return false;
}

// Per-tenant dispatch workers are named `tenant-<tenantId>`; otherwise try to
// pull the tenant out of the request path (/api/.../:tenantId/...). Best-effort.
function extractTenantId(event: TraceEvent): string | null {
  const name = event.scriptName || '';
  if (name.startsWith('tenant-') && name !== 'tenant-worker-template') {
    return name.slice('tenant-'.length);
  }
  const url = event.event?.request?.url;
  if (url) {
    const m = url.match(/\/api\/[^/]+\/([a-z0-9-]+)\//i);
    if (m) return m[1];
  }
  return null;
}

function flattenLogMessage(message: unknown[]): string {
  try {
    return message
      .map((m) => (typeof m === 'string' ? m : JSON.stringify(m)))
      .join(' ');
  } catch {
    return String(message);
  }
}

function toStoredError(event: TraceEvent): StoredError {
  const eventTimestamp = event.eventTimestamp || Date.now();
  const req = event.event?.request;
  return {
    id: crypto.randomUUID(),
    scriptName: event.scriptName || 'unknown',
    tenantId: extractTenantId(event),
    outcome: event.outcome,
    eventTimestamp,
    receivedAt: new Date().toISOString(),
    request: {
      url: req?.url ?? null,
      method: req?.method ?? null,
      colo: req?.cf?.colo ?? null,
      country: req?.cf?.country ?? null,
    },
    exceptions: (event.exceptions || []).map((e) => ({
      name: e.name,
      message: e.message,
      timestamp: e.timestamp,
    })),
    logs: (event.logs || [])
      .filter((l) => l.level === 'error' || l.level === 'warn')
      .map((l) => ({ level: l.level, message: flattenLogMessage(l.message), timestamp: l.timestamp })),
  };
}

export default {
  /**
   * Tail handler — receives a batch of execution traces from every producer
   * worker. We persist the failing ones to R2 (and optionally alert), doing the
   * I/O in `waitUntil` so the handler returns immediately.
   */
  async tail(events: TraceEvent[], env: Env, ctx: ExecutionContext): Promise<void> {
    const failures = (events || []).filter(isFailure).map(toStoredError);
    if (failures.length === 0) return;
    ctx.waitUntil(persistErrors(env, failures));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    // Optional auth gate (only enforced when DASHBOARD_TOKEN is configured).
    if (env.DASHBOARD_TOKEN && url.pathname !== '/health') {
      const provided =
        url.searchParams.get('token') ||
        (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      if (provided !== env.DASHBOARD_TOKEN) {
        return new Response('Unauthorized', { status: 401, headers: CORS_HEADERS });
      }
    }

    try {
      if (url.pathname === '/health') {
        return json({ status: 'ok', environment: env.ENVIRONMENT });
      }

      if (url.pathname === '/api/errors/recent' && request.method === 'GET') {
        const limit = clampLimit(url.searchParams.get('limit'));
        const date = url.searchParams.get('date') || todayUtc();
        const errors = await getRecentErrors(env, date, limit);
        return json(errors);
      }

      if (url.pathname === '/api/errors/dashboard' && request.method === 'GET') {
        return json(await getDashboardData(env));
      }

      if (url.pathname.startsWith('/api/errors/script/') && request.method === 'GET') {
        const scriptName = decodeURIComponent(url.pathname.split('/').pop() || '');
        const limit = clampLimit(url.searchParams.get('limit'));
        const all = await getRecentErrors(env, todayUtc(), 500);
        return json(all.filter((e) => e.scriptName === scriptName).slice(0, limit));
      }

      if (url.pathname === '/' || url.pathname === '/dashboard') {
        return new Response(getDashboardHTML(), {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }

      return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
    } catch (error) {
      console.error('[TailConsumer] fetch error:', error);
      return json({ error: error instanceof Error ? error.message : 'Internal error' }, 500);
    }
  },
};

// ---------------------------------------------------------------------------
// Storage (R2)
// ---------------------------------------------------------------------------

// One object per tail batch, keyed by date/hour so the dashboard can list a
// day cheaply by prefix. Mirrors the layout used by the telemetry worker.
async function persistErrors(env: Env, errors: StoredError[]): Promise<void> {
  const now = new Date();
  const date = now.toISOString().split('T')[0]; // YYYY-MM-DD (UTC)
  const hour = now.toISOString().split('T')[1].split(':')[0]; // HH
  const scriptName = errors[0]?.scriptName || 'unknown';
  const key = `errors/${date}/${hour}/${scriptName}-${now.getTime()}-${crypto.randomUUID().slice(0, 8)}.json`;

  await env.TAIL_ERRORS.put(key, JSON.stringify(errors), {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: {
      scriptName,
      count: String(errors.length),
      receivedAt: now.toISOString(),
    },
  });

  if (env.SLACK_WEBHOOK_URL) {
    await alertSlack(env, errors).catch((e) => console.error('[TailConsumer] alert failed:', e));
  }
}

async function getRecentErrors(env: Env, date: string, limit: number): Promise<StoredError[]> {
  const listed = await env.TAIL_ERRORS.list({ prefix: `errors/${date}/`, limit: 1000 });
  // Most recent batches first (keys end with the millisecond timestamp).
  const objects = [...listed.objects].sort((a, b) => (a.key < b.key ? 1 : -1));

  const out: StoredError[] = [];
  for (const obj of objects) {
    if (out.length >= limit) break;
    const file = await env.TAIL_ERRORS.get(obj.key);
    if (!file) continue;
    try {
      const batch: StoredError[] = JSON.parse(await file.text());
      out.push(...batch);
    } catch {
      // skip malformed object
    }
  }
  return out
    .sort((a, b) => b.eventTimestamp - a.eventTimestamp)
    .slice(0, limit);
}

async function getDashboardData(env: Env): Promise<{
  date: string;
  totalErrors: number;
  totalBatches: number;
  byScript: Record<string, number>;
  byOutcome: Record<string, number>;
  recentErrors: StoredError[];
}> {
  const date = todayUtc();
  const listed = await env.TAIL_ERRORS.list({ prefix: `errors/${date}/`, limit: 1000 });

  const byScript: Record<string, number> = {};
  const byOutcome: Record<string, number> = {};
  const all: StoredError[] = [];

  for (const obj of listed.objects) {
    const file = await env.TAIL_ERRORS.get(obj.key);
    if (!file) continue;
    try {
      const batch: StoredError[] = JSON.parse(await file.text());
      for (const e of batch) {
        byScript[e.scriptName] = (byScript[e.scriptName] || 0) + 1;
        byOutcome[e.outcome] = (byOutcome[e.outcome] || 0) + 1;
        all.push(e);
      }
    } catch {
      // skip malformed object
    }
  }

  return {
    date,
    totalErrors: all.length,
    totalBatches: listed.objects.length,
    byScript: sortRecord(byScript),
    byOutcome: sortRecord(byOutcome),
    recentErrors: all.sort((a, b) => b.eventTimestamp - a.eventTimestamp).slice(0, 50),
  };
}

async function alertSlack(env: Env, errors: StoredError[]): Promise<void> {
  const first = errors[0];
  const summary = first.exceptions[0]?.message || first.logs[0]?.message || first.outcome;
  const text =
    `:rotating_light: *${errors.length}* worker error(s) on \`${first.scriptName}\`` +
    (first.tenantId ? ` (tenant \`${first.tenantId}\`)` : '') +
    `\n> ${summary.slice(0, 300)}`;
  await fetch(env.SLACK_WEBHOOK_URL!, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

function clampLimit(raw: string | null): number {
  const n = parseInt(raw || '50', 10);
  if (Number.isNaN(n)) return 50;
  return Math.min(500, Math.max(1, n));
}

function todayUtc(): string {
  return new Date().toISOString().split('T')[0];
}

function sortRecord(rec: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(rec).sort((a, b) => b[1] - a[1]));
}

// ---------------------------------------------------------------------------
// Dashboard UI
// ---------------------------------------------------------------------------

function getDashboardHTML(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Worker Errors — Tail Consumer</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0f172a; color: #e2e8f0; min-height: 100vh; padding: 24px;
    }
    .container { max-width: 1400px; margin: 0 auto; }
    h1 { font-size: 1.8em; margin-bottom: 4px; }
    .subtitle { color: #94a3b8; font-size: 13px; margin-bottom: 24px; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 16px; margin-bottom: 24px; }
    .stat-card { background: #1e293b; padding: 20px; border-radius: 12px; border: 1px solid #334155; }
    .stat-label { color: #94a3b8; font-size: 11px; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 8px; }
    .stat-value { font-size: 30px; font-weight: 700; color: #f87171; }
    .stat-value.muted { color: #38bdf8; }
    .controls { background: #1e293b; padding: 16px; border-radius: 12px; border: 1px solid #334155; margin-bottom: 20px; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
    .controls input, .controls button, .controls select {
      padding: 9px 14px; border: 1px solid #334155; border-radius: 8px; font-size: 13px; background: #0f172a; color: #e2e8f0;
    }
    .controls button { background: #2563eb; border: none; cursor: pointer; font-weight: 600; }
    .controls button:hover { background: #1d4ed8; }
    .chips { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; }
    .chip { background: #1e293b; border: 1px solid #334155; border-radius: 999px; padding: 6px 14px; font-size: 12px; cursor: pointer; }
    .chip:hover { border-color: #2563eb; }
    .chip b { color: #f87171; }
    .events { background: #1e293b; border-radius: 12px; border: 1px solid #334155; overflow: hidden; }
    .event { padding: 18px; border-bottom: 1px solid #334155; }
    .event:last-child { border-bottom: none; }
    .event-header { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; }
    .badges { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .badge { font-size: 11px; padding: 4px 10px; border-radius: 6px; font-weight: 600; }
    .badge.script { background: #334155; color: #cbd5e1; }
    .badge.tenant { background: #164e63; color: #67e8f9; }
    .badge.outcome { background: #7f1d1d; color: #fecaca; text-transform: uppercase; }
    .event-time { color: #64748b; font-size: 12px; font-family: monospace; }
    .exc { background: #0f172a; border-left: 3px solid #f87171; border-radius: 4px; padding: 10px 12px; margin-top: 8px; font-family: monospace; font-size: 12px; white-space: pre-wrap; }
    .exc .name { color: #f87171; font-weight: 700; }
    .log { background: #0f172a; border-left: 3px solid #fbbf24; border-radius: 4px; padding: 8px 12px; margin-top: 6px; font-family: monospace; font-size: 12px; white-space: pre-wrap; }
    .log.error { border-left-color: #f87171; }
    .req { color: #64748b; font-size: 12px; margin-top: 8px; font-family: monospace; }
    .loading, .empty { text-align: center; padding: 50px; color: #64748b; }
    .err-banner { background: #7f1d1d; color: #fecaca; padding: 14px; border-radius: 8px; margin-bottom: 16px; }
  </style>
</head>
<body>
  <div class="container">
    <h1>🛑 Worker Errors</h1>
    <div class="subtitle">Live exceptions &amp; error logs streamed from producer Workers via Tail. Persisted to R2.</div>

    <div class="stats">
      <div class="stat-card"><div class="stat-label">Errors Today</div><div class="stat-value" id="totalErrors">-</div></div>
      <div class="stat-card"><div class="stat-label">Batches</div><div class="stat-value muted" id="totalBatches">-</div></div>
      <div class="stat-card"><div class="stat-label">Scripts Affected</div><div class="stat-value muted" id="totalScripts">-</div></div>
      <div class="stat-card"><div class="stat-label">UTC Date</div><div class="stat-value muted" id="date" style="font-size:18px;">-</div></div>
    </div>

    <div class="controls">
      <label>Limit</label>
      <input type="number" id="limit" value="50" style="width:90px;" />
      <input type="text" id="filter" placeholder="Filter by script name" style="flex:1; min-width:200px;" />
      <button onclick="load()">🔍 Refresh</button>
      <button onclick="toggleAuto()" id="autoBtn">🔄 Auto (15s)</button>
    </div>

    <div class="chips" id="chips"></div>
    <div id="banner"></div>
    <div class="events" id="events"><div class="loading">Loading…</div></div>
  </div>

  <script>
    const ORIGIN = window.location.origin;
    const TOKEN = new URLSearchParams(window.location.search).get('token');
    const q = (p) => TOKEN ? (p.includes('?') ? p + '&token=' + TOKEN : p + '?token=' + TOKEN) : p;
    let auto = null;

    async function load() {
      const banner = document.getElementById('banner');
      const events = document.getElementById('events');
      banner.innerHTML = '';
      try {
        const dash = await (await fetch(q(ORIGIN + '/api/errors/dashboard'))).json();
        document.getElementById('totalErrors').textContent = dash.totalErrors ?? 0;
        document.getElementById('totalBatches').textContent = dash.totalBatches ?? 0;
        document.getElementById('totalScripts').textContent = Object.keys(dash.byScript || {}).length;
        document.getElementById('date').textContent = dash.date || '-';

        document.getElementById('chips').innerHTML = Object.entries(dash.byScript || {})
          .map(([s, c]) => '<div class="chip" onclick="setFilter(\\'' + s + '\\')">' + escapeHtml(s) + ' <b>' + c + '</b></div>')
          .join('');

        const limit = document.getElementById('limit').value || 50;
        const filter = document.getElementById('filter').value.trim();
        let list = await (await fetch(q(ORIGIN + '/api/errors/recent?limit=' + limit))).json();
        if (filter) list = list.filter(e => (e.scriptName || '').includes(filter));
        render(list);
      } catch (e) {
        banner.innerHTML = '<div class="err-banner">❌ ' + escapeHtml(e.message) + '</div>';
        events.innerHTML = '';
      }
    }

    function render(list) {
      const events = document.getElementById('events');
      if (!list || list.length === 0) { events.innerHTML = '<div class="empty">No errors recorded 🎉</div>'; return; }
      events.innerHTML = list.map(e => {
        const excs = (e.exceptions || []).map(x =>
          '<div class="exc"><span class="name">' + escapeHtml(x.name || 'Error') + ':</span> ' + escapeHtml(x.message || '') + '</div>'
        ).join('');
        const logs = (e.logs || []).map(l =>
          '<div class="log ' + (l.level === 'error' ? 'error' : '') + '">[' + escapeHtml(l.level) + '] ' + escapeHtml(l.message || '') + '</div>'
        ).join('');
        const req = e.request && e.request.url
          ? '<div class="req">' + escapeHtml((e.request.method || '') + ' ' + e.request.url) +
            (e.request.colo ? ' · ' + escapeHtml(e.request.colo) : '') + '</div>'
          : '';
        return '<div class="event">' +
          '<div class="event-header"><div class="badges">' +
            '<span class="badge script">' + escapeHtml(e.scriptName) + '</span>' +
            (e.tenantId ? '<span class="badge tenant">🏢 ' + escapeHtml(e.tenantId) + '</span>' : '') +
            '<span class="badge outcome">' + escapeHtml(e.outcome) + '</span>' +
          '</div><span class="event-time">' + new Date(e.eventTimestamp).toLocaleString() + '</span></div>' +
          excs + logs + req +
        '</div>';
      }).join('');
    }

    function setFilter(s) { document.getElementById('filter').value = s; load(); }
    function escapeHtml(t) { const d = document.createElement('div'); d.textContent = (t == null ? '' : String(t)); return d.innerHTML; }
    function toggleAuto() {
      const btn = document.getElementById('autoBtn');
      if (auto) { clearInterval(auto); auto = null; btn.textContent = '🔄 Auto (15s)'; }
      else { auto = setInterval(load, 15000); btn.textContent = '⏸️ Stop'; load(); }
    }

    load();
  </script>
</body>
</html>`;
}
