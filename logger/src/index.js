/* visitor log for traytracing.me

   In front of the site (hosts in SITE_HOSTS): every request passes through here on its way to GitHub Pages.
   Each one that is not a static asset becomes a row: IP, Cloudflare geo/network data, every request header, the
   response status and a bot label. HTML pages get the row's id injected, so log.js can attach what the browser knows.

     POST /_log/hit   browser details for a row (or a whole new row when the page was not served through here)
     POST /_log/bye   time on page and what the visitor did
     GET  /_log/      the log viewer            (password = VIEW_TOKEN, any username)
     GET  /_log/api/hits?before=<ts>&limit=<n>&kind=people|other

   On the workers.dev address the same endpoints live at the root (/hit, /bye, /, /api/hits). */
import viewer from "./viewer.html";

const SCHEMA = `CREATE TABLE IF NOT EXISTS hits (
  id TEXT PRIMARY KEY, ts INTEGER NOT NULL, ip TEXT,
  country TEXT, region TEXT, city TEXT, as_org TEXT,
  ua TEXT, referrer TEXT, url TEXT,
  duration_ms INTEGER, load_ms INTEGER,
  cf TEXT, headers TEXT, client TEXT,
  method TEXT, path TEXT, status INTEGER, host TEXT,
  bot TEXT, vid TEXT, fp TEXT, js INTEGER DEFAULT 0, activity TEXT)`;
const INDEXES = ["ts", "ip", "vid"].map(c => `CREATE INDEX IF NOT EXISTS hits_${c} ON hits (${c})`);

const MAX_BODY = 32768, DAY = 864e5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/* files a page pulls in by itself; logging them would bury the visits */
const ASSET = /\.(js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|bin|json|woff2?|ttf|otf|mp4|webm|wasm)$/i;

const BOTS = [
  [/ChatGPT-User/i, "ChatGPT (asked by a user)"], [/OAI-SearchBot/i, "ChatGPT search"], [/GPTBot/i, "OpenAI crawler"],
  [/Claude-User/i, "Claude (asked by a user)"], [/Claude-SearchBot/i, "Claude search"], [/ClaudeBot|anthropic-ai/i, "Anthropic crawler"],
  [/Perplexity-User/i, "Perplexity (asked by a user)"], [/PerplexityBot/i, "Perplexity crawler"],
  [/Google-Extended|GoogleOther/i, "Google AI crawler"], [/Googlebot/i, "Googlebot"], [/Google-InspectionTool|Google-Site-Verification|Chrome-Lighthouse|Google-PageRenderer/i, "Google tools"],
  [/bingbot|BingPreview|msnbot/i, "Bing"], [/DuckDuckBot|DuckAssistBot/i, "DuckDuckGo"], [/Applebot/i, "Applebot"], [/YandexBot/i, "Yandex"], [/Baiduspider/i, "Baidu"],
  [/facebookexternalhit|meta-externalagent|FacebookBot/i, "Meta / link preview"], [/Twitterbot/i, "X link preview"], [/Slackbot/i, "Slack link preview"],
  [/Discordbot/i, "Discord link preview"], [/TelegramBot/i, "Telegram link preview"], [/WhatsApp/i, "WhatsApp link preview"], [/LinkedInBot/i, "LinkedIn link preview"],
  [/Bytespider/i, "ByteDance crawler"], [/Amazonbot/i, "Amazon crawler"], [/CCBot/i, "Common Crawl"],
  [/AhrefsBot/i, "Ahrefs"], [/SemrushBot/i, "Semrush"], [/MJ12bot/i, "Majestic"], [/DotBot/i, "Moz"], [/PetalBot/i, "Huawei Petal"],
  [/UptimeRobot|Pingdom|StatusCake/i, "uptime monitor"], [/HeadlessChrome|PhantomJS|Puppeteer|Playwright/i, "headless browser"],
  [/^curl\//i, "curl"], [/^Wget\//i, "wget"], [/python-requests|python-httpx|aiohttp|Python-urllib/i, "Python script"], [/Go-http-client/i, "Go script"],
  [/node-fetch|axios|undici|^node/i, "Node script"], [/okhttp|Java\//i, "Java client"], [/Scrapy/i, "Scrapy"], [/GitHub/i, "GitHub"],
  [/bot|crawl|spider|slurp|preview|scan|fetch|monitor/i, "bot"],
];
const bot = (ua) => !ua ? "no user agent" : BOTS.find(([re]) => re.test(ua))?.[1] ?? null;

let ready;
function init(env) {
  ready ??= env.DB.batch([SCHEMA, ...INDEXES].map(q => env.DB.prepare(q))).catch(e => { ready = undefined; throw e; });
  return ready;
}

const text = (v, max = 2048) => typeof v === "string" ? v.slice(0, max) : null;
const int = (v) => Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
const list = (s) => (s || "").split(",").map(x => x.trim()).filter(Boolean);
const cookie = (request, name) => (request.headers.get("Cookie") || "").split(/;\s*/).find(c => c.startsWith(name + "="))?.slice(name.length + 1);

/* what the request alone tells us, whoever sent it */
function seen(request) {
  const cf = Object.fromEntries(Object.entries(request.cf || {}).filter(([k]) => !/^tls(Client|Exported)|^requestHeaderNames$/.test(k)));
  const ua = text(request.headers.get("User-Agent"));
  return { ip: request.headers.get("CF-Connecting-IP"), cf, ua, bot: bot(ua), headers: Object.fromEntries(request.headers) };
}

async function insert(env, row) {
  await init(env);
  const cols = Object.keys(row);
  await env.DB.prepare(`INSERT OR IGNORE INTO hits (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...cols.map(c => row[c] ?? null)).run();
}

const base = (id, s) => ({
  id, ts: Date.now(), ip: s.ip, country: s.cf.country, region: s.cf.region, city: s.cf.city, as_org: s.cf.asOrganization,
  ua: s.ua, bot: s.bot, cf: JSON.stringify(s.cf), headers: JSON.stringify(s.headers),
});

/* ───── in front of the site ───── */
async function front(request, env, ctx) {
  const url = new URL(request.url), asset = ASSET.test(url.pathname);
  let upstream = env.ORIGIN ? new Request(env.ORIGIN + url.pathname + url.search, request) : request;   // ORIGIN: local testing only
  if (!asset && request.method === "GET") {
    /* always fetch pages in full: a "not modified" reply has no body to put the visit id in */
    upstream = new Request(upstream);
    upstream.headers.delete("If-None-Match"); upstream.headers.delete("If-Modified-Since");
  }
  const response = await fetch(upstream);
  if (asset) return response;

  const html = (response.headers.get("Content-Type") || "").includes("text/html");
  const id = crypto.randomUUID(), s = seen(request);
  const known = cookie(request, "v"), vid = UUID.test(known) ? known : html ? crypto.randomUUID() : null;
  ctx.waitUntil(insert(env, {
    ...base(id, s), vid, js: 0, method: request.method, host: url.host, path: url.pathname + url.search, url: url.href,
    status: response.status, referrer: text(request.headers.get("Referer")),
  }).catch(e => console.error("log failed", e)));
  if (!html) return response;

  const rewritten = new HTMLRewriter().on("head", { element(el) { el.append(`<script>window.__visit="${id}"</script>`, { html: true }); } }).transform(response);
  const out = new Response(rewritten.body, rewritten);
  /* a cached page would replay an old visit id and skip this worker entirely */
  out.headers.set("Cache-Control", "no-store");
  for (const h of ["ETag", "Last-Modified", "Expires", "Content-Length"]) out.headers.delete(h);
  if (vid !== known) out.headers.append("Set-Cookie", `v=${vid}; Path=/; Max-Age=63072000; Secure; HttpOnly; SameSite=Lax`);
  return out;
}

/* ───── from log.js ───── */
async function body(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY) return null;
  try { const v = JSON.parse(raw); return v && typeof v === "object" && !Array.isArray(v) && UUID.test(v.id) ? v : null; } catch { return null; }
}

async function hit(request, env) {
  const data = await body(request);
  if (!data) return new Response(null, { status: 400 });
  const { id, ...client } = data, s = seen(request);
  const vid = UUID.test(client.visitor?.id) ? client.visitor.id : null, fp = text(client.fingerprint?.hash, 64);
  const automated = client.webdriver === true ? "automated browser" : null;
  await init(env);
  /* the id is the key: only the page that was served it can fill the row in, and only once */
  const filled = await env.DB.prepare(`UPDATE hits SET client = ?, js = 1, fp = ?, vid = COALESCE(vid, ?), bot = COALESCE(bot, ?),
                                       referrer = COALESCE(NULLIF(referrer, ''), ?) WHERE id = ? AND js = 0 AND ts > ?`)
    .bind(JSON.stringify(client), fp, vid, automated, text(client.referrer), id, Date.now() - DAY).run();
  if (!filled.meta.changes) {
    let page = null; try { page = new URL(client.url); } catch {}
    await insert(env, {
      ...base(id, s), bot: s.bot ?? automated, vid, fp, js: 1, method: "GET", host: page?.host, path: page && page.pathname + page.search,
      url: text(client.url), referrer: text(client.referrer), client: JSON.stringify(client),
    });
  }
  return new Response(null, { status: 204 });
}

async function bye(request, env) {
  const data = await body(request);
  if (!data) return new Response(null, { status: 400 });
  const activity = data.activity && typeof data.activity === "object" ? JSON.stringify(data.activity) : null;
  await init(env);
  await env.DB.prepare("UPDATE hits SET duration_ms = MAX(COALESCE(duration_ms, 0), ?), load_ms = COALESCE(?, load_ms), activity = COALESCE(?, activity) WHERE id = ? AND ts > ?")
    .bind(int(data.duration) ?? 0, int(data.load), activity, data.id, Date.now() - DAY).run();
  return new Response(null, { status: 204 });
}

/* ───── the viewer ───── */
async function authorized(request, env) {
  const [scheme, value] = (request.headers.get("Authorization") || "").split(" ");
  if (scheme !== "Basic" || !value) return false;
  let given;
  try { given = atob(value); } catch { return false; }
  given = given.slice(given.indexOf(":") + 1);
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([given, env.VIEW_TOKEN].map(v => crypto.subtle.digest("SHA-256", enc.encode(v))));
  return crypto.subtle.timingSafeEqual(a, b);
}

async function hits(url, env) {
  const before = Number(url.searchParams.get("before")) || Number.MAX_SAFE_INTEGER;
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), 500);
  const kind = { people: "AND h.js = 1 AND h.bot IS NULL", other: "AND (h.js = 0 OR h.bot IS NOT NULL)" }[url.searchParams.get("kind")] || "";
  const parse = (v) => { try { return JSON.parse(v || "{}"); } catch { return {}; } };
  await init(env);
  const [rows, stats] = await env.DB.batch([
    env.DB.prepare(`SELECT h.*, (SELECT COUNT(*) FROM hits x WHERE x.ip = h.ip) AS ip_visits,
                    (SELECT COUNT(*) FROM hits x WHERE x.vid = h.vid) AS vid_visits
                    FROM hits h WHERE h.ts < ? ${kind} ORDER BY h.ts DESC LIMIT ?`).bind(before, limit),
    env.DB.prepare(`SELECT COUNT(*) AS total, COUNT(DISTINCT ip) AS ips, COALESCE(SUM(ts > ?), 0) AS day,
                    COALESCE(SUM(js = 1 AND bot IS NULL), 0) AS people FROM hits`).bind(Date.now() - DAY),
  ]);
  const out = rows.results.map(r => ({ ...r, cf: parse(r.cf), headers: parse(r.headers), client: parse(r.client), activity: parse(r.activity) }));
  return Response.json({ hits: out, stats: stats.results[0] }, { headers: { "Cache-Control": "no-store" } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let path = url.pathname;
    if (list(env.SITE_HOSTS).includes(url.host)) {
      if (path !== "/_log" && !path.startsWith("/_log/")) {
        /* logging must never take the site down: on any failure, serve the page untouched */
        try { return await front(request, env, ctx); } catch (e) { console.error("front failed", e); return fetch(request); }
      }
      if (path === "/_log") return Response.redirect(url.origin + "/_log/", 302);
      path = path.slice(5);
    }
    if (request.method === "POST" && (path === "/hit" || path === "/bye")) {
      if (!list(env.ALLOWED_ORIGINS).includes(request.headers.get("Origin"))) return new Response(null, { status: 403 });
      return path === "/hit" ? hit(request, env) : bye(request, env);
    }
    if (request.method === "GET" && (path === "/" || path === "/api/hits")) {
      if (!env.VIEW_TOKEN) return new Response("VIEW_TOKEN is not set. Run: npx wrangler secret put VIEW_TOKEN", { status: 503 });
      if (!await authorized(request, env)) return new Response("Password required.", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="visitor log", charset="UTF-8"' } });
      if (path === "/api/hits") return hits(url, env);
      return new Response(viewer, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
    }
    return new Response(null, { status: 404 });
  },
};
