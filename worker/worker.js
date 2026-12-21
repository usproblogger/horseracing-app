// Cloudflare Worker: tap-to-refresh proxy for the horse racing app.
// Holds the Crawlora key as the Worker secret CRAWLORA_API_KEY; the browser never sees it.
// Allows exactly one upstream route: GET /fanduel/racing/race for a given track code and race number.
//   GET https://<worker>/race?track=GP&number=5
// Responses are cached for 60 s per race, and upstream calls are capped per minute.

const UPSTREAM = "https://api.crawlora.net/api/v1/fanduel/racing/race";
const INCLUDE = "handicapping,timeform,pool_grids";
const CACHE_SECONDS = 60;
const MAX_UPSTREAM_PER_MIN = 3;   // Crawlora plan: 15/min shared with the sweeps (which use at most 12)
const MAX_PER_IP_PER_MIN = 6;     // cached hits count too, so one person can't hammer it
const ALLOWED_ORIGINS = ["https://usproblogger.github.io"];

let minute = 0, upstreamCount = 0, ipCounts = new Map();

function cors(req) {
  const o = req.headers.get("Origin") || "";
  const allow = ALLOWED_ORIGINS.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o) ? o : ALLOWED_ORIGINS[0];
  return { "Access-Control-Allow-Origin": allow, "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Max-Age": "86400", Vary: "Origin" };
}
function json(req, status, obj, extra = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...cors(req), ...extra } });
}
function tick() {
  const m = Math.floor(Date.now() / 60000);
  if (m !== minute) { minute = m; upstreamCount = 0; ipCounts = new Map(); }
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    if (req.method !== "GET") return json(req, 405, { error: "GET only" });
    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/health") return json(req, 200, { ok: true, configured: !!env.CRAWLORA_API_KEY, route: "/race?track=XXX&number=N" });
    if (url.pathname !== "/race") return json(req, 404, { error: "Only /race is allowed" });

    const track = (url.searchParams.get("track") || "").toUpperCase();
    const number = url.searchParams.get("number") || "";
    if (!/^[A-Z0-9]{1,5}$/.test(track) || !/^\d{1,2}$/.test(number) || +number < 1 || +number > 30) return json(req, 400, { error: "Bad track or number" });
    if (!env.CRAWLORA_API_KEY) return json(req, 503, { error: "Proxy not configured yet (Worker secret CRAWLORA_API_KEY missing)" });

    tick();
    const ip = req.headers.get("CF-Connecting-IP") || "?";
    const n = (ipCounts.get(ip) || 0) + 1; ipCounts.set(ip, n);
    if (n > MAX_PER_IP_PER_MIN) return json(req, 429, { error: "Too many refreshes from you this minute. Try again shortly." }, { "retry-after": "60" });

    const cache = caches.default;
    const key = new Request(`https://cache.horseracing.invalid/race/${track}/${+number}`);
    const hit = await cache.match(key);
    if (hit) {
      const body = await hit.text();
      return new Response(body, { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-proxy-cache": "HIT", "x-fetched-at": hit.headers.get("x-fetched-at") || "", ...cors(req) } });
    }
    if (upstreamCount >= MAX_UPSTREAM_PER_MIN) return json(req, 429, { error: "The refresh limit for this minute is used up. Try again in a minute." }, { "retry-after": "60" });
    upstreamCount++;

    const up = await fetch(`${UPSTREAM}?track=${track}&number=${+number}&include=${INCLUDE}`, { headers: { "x-api-key": env.CRAWLORA_API_KEY, accept: "application/json" } });
    if (up.status === 404) return json(req, 404, { error: "That race is not on today's card." });
    if (up.status === 429) return json(req, 429, { error: "The data service is busy (rate limit). Try again in a minute." }, { "retry-after": "60" });
    if (!up.ok) return json(req, 502, { error: "Data service error " + up.status });
    const body = await up.text();
    const fetchedAt = new Date().toISOString();
    ctx.waitUntil(cache.put(key, new Response(body, { headers: { "content-type": "application/json", "cache-control": `public, max-age=${CACHE_SECONDS}`, "x-fetched-at": fetchedAt } })));
    return new Response(body, { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-proxy-cache": "MISS", "x-fetched-at": fetchedAt, ...cors(req) } });
  }
};
