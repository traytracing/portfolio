/* visitor log for traytracing.me
   POST /hit   one row per page load: IP, Cloudflare geo/network data, every request header, and what log.js read from the browser
   POST /bye   time on page, sent when the tab is hidden or closed
   GET  /      the log viewer            (password = VIEW_TOKEN, any username)
   GET  /api/hits?before=<ts>&limit=<n>  same data as JSON */
import viewer from "./viewer.html";

const SCHEMA = `CREATE TABLE IF NOT EXISTS hits (
  id TEXT PRIMARY KEY, ts INTEGER NOT NULL, ip TEXT,
  country TEXT, region TEXT, city TEXT, as_org TEXT,
  ua TEXT, referrer TEXT, url TEXT,
  duration_ms INTEGER, load_ms INTEGER,
  cf TEXT, headers TEXT, client TEXT)`;
const INDEXES = ["CREATE INDEX IF NOT EXISTS hits_ts ON hits (ts)", "CREATE INDEX IF NOT EXISTS hits_ip ON hits (ip)"];

const MAX_BODY = 16384;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let ready;
function init(env) {
  ready ??= env.DB.batch([SCHEMA, ...INDEXES].map(q => env.DB.prepare(q))).catch(e => { ready = undefined; throw e; });
  return ready;
}

const text = (v, max = 2048) => typeof v === "string" ? v.slice(0, max) : null;
const int = (v) => Number.isFinite(v) && v >= 0 ? Math.round(v) : null;

async function body(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY) return null;
  try { const v = JSON.parse(raw); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
}

function allowed(request, env) {
  const origins = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  return origins.includes(request.headers.get("Origin"));
}

async function hit(request, env) {
  const data = await body(request);
  if (!data || !UUID.test(data.id)) return new Response(null, { status: 400 });
  const { id, ...client } = data;
  const cf = Object.fromEntries(Object.entries(request.cf || {}).filter(([k]) => !/^tls(Client|Exported)|^requestHeaderNames$/.test(k)));
  const headers = Object.fromEntries(request.headers);
  await init(env);
  await env.DB.prepare(`INSERT OR IGNORE INTO hits (id, ts, ip, country, region, city, as_org, ua, referrer, url, cf, headers, client)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, Date.now(), request.headers.get("CF-Connecting-IP"),
      cf.country ?? null, cf.region ?? null, cf.city ?? null, cf.asOrganization ?? null,
      text(request.headers.get("User-Agent")), text(client.referrer), text(client.url),
      JSON.stringify(cf), JSON.stringify(headers), JSON.stringify(client))
    .run();
  return new Response(null, { status: 204 });
}

async function bye(request, env) {
  const data = await body(request);
  if (!data || !UUID.test(data.id)) return new Response(null, { status: 400 });
  await init(env);
  /* the IP has to match the one that opened the visit, so nobody else can rewrite a row */
  await env.DB.prepare("UPDATE hits SET duration_ms = MAX(COALESCE(duration_ms, 0), ?), load_ms = COALESCE(?, load_ms) WHERE id = ? AND ip IS ?")
    .bind(int(data.duration) ?? 0, int(data.load), data.id, request.headers.get("CF-Connecting-IP"))
    .run();
  return new Response(null, { status: 204 });
}

async function authorized(request, env) {
  if (!env.VIEW_TOKEN) return false;
  const [scheme, value] = (request.headers.get("Authorization") || "").split(" ");
  if (scheme !== "Basic" || !value) return false;
  let given;
  try { given = atob(value); } catch { return false; }
  given = given.slice(given.indexOf(":") + 1);
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([given, env.VIEW_TOKEN].map(s => crypto.subtle.digest("SHA-256", enc.encode(s))));
  return crypto.subtle.timingSafeEqual(a, b);
}

async function list(url, env) {
  const before = Number(url.searchParams.get("before")) || Number.MAX_SAFE_INTEGER;
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), 500);
  const dayAgo = Date.now() - 864e5;
  await init(env);
  const [rows, stats] = await env.DB.batch([
    env.DB.prepare("SELECT h.*, (SELECT COUNT(*) FROM hits x WHERE x.ip = h.ip) AS visits FROM hits h WHERE h.ts < ? ORDER BY h.ts DESC LIMIT ?").bind(before, limit),
    env.DB.prepare("SELECT COUNT(*) AS total, COUNT(DISTINCT ip) AS people, SUM(ts > ?) AS day FROM hits").bind(dayAgo),
  ]);
  const hits = rows.results.map(r => ({ ...r, cf: JSON.parse(r.cf || "{}"), headers: JSON.parse(r.headers || "{}"), client: JSON.parse(r.client || "{}") }));
  return Response.json({ hits, stats: stats.results[0] }, { headers: { "Cache-Control": "no-store" } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "POST" && (url.pathname === "/hit" || url.pathname === "/bye")) {
      if (!allowed(request, env)) return new Response(null, { status: 403 });
      return url.pathname === "/hit" ? hit(request, env) : bye(request, env);
    }
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/api/hits")) {
      if (!env.VIEW_TOKEN) return new Response("VIEW_TOKEN is not set. Run: npx wrangler secret put VIEW_TOKEN", { status: 503 });
      if (!await authorized(request, env)) return new Response("Password required.", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="visitor log", charset="UTF-8"' } });
      if (url.pathname === "/api/hits") return list(url, env);
      return new Response(viewer, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
    }
    return new Response(null, { status: 404 });
  },
};
