// Small Crawlora client for the sweeps: rate limit, retries, credit guard.
// The key comes from the CRAWLORA_API_KEY environment variable (a GitHub Actions secret). Never log it.
"use strict";

const BASE = "https://api.crawlora.net/api/v1/fanduel/racing";
const KEY = process.env.CRAWLORA_API_KEY || "";
const PER_MIN = +(process.env.CRAWLORA_PER_MIN || 12);          // plan allows 15/min; leave room for the tap-to-refresh Worker
const DAILY_RESERVE = +(process.env.DAILY_RESERVE || 300);       // stop when the 5,000/day cap has fewer left than this
const MONTHLY_RESERVE = +(process.env.MONTHLY_RESERVE || 300);   // stop when the 20,000/month plan has fewer left than this

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamps = [];
const usage = { calls: 0, ok: 0, credits: 0, daily_remaining: null, monthly_remaining: null, stopped: null };

class BudgetStop extends Error {}

async function throttle() {
  for (;;) {
    const now = Date.now();
    while (stamps.length && now - stamps[0] > 60500) stamps.shift();
    if (stamps.length < PER_MIN) { stamps.push(now); return; }
    await sleep(60500 - (now - stamps[0]) + 50);
  }
}

function guard() {
  if (usage.daily_remaining !== null && usage.daily_remaining < DAILY_RESERVE) { usage.stopped = "daily cap reserve reached"; throw new BudgetStop(usage.stopped); }
  if (usage.monthly_remaining !== null && usage.monthly_remaining < MONTHLY_RESERVE) { usage.stopped = "monthly credit reserve reached"; throw new BudgetStop(usage.stopped); }
}

// GET a racing route. Returns { status, data }. 404 is returned, not thrown. 429 and 5xx retry.
async function get(route, params = {}) {
  if (!KEY) throw new Error("CRAWLORA_API_KEY is not set");
  guard();
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null)).toString();
  const url = BASE + route + (qs ? "?" + qs : "");
  let attempt = 0;
  for (;;) {
    attempt++;
    await throttle();
    let res, body = null;
    try {
      res = await fetch(url, { headers: { "x-api-key": KEY, accept: "application/json" }, signal: AbortSignal.timeout(45000) });
      usage.calls++;
      const h = n => res.headers.get(n);
      if (h("x-daily-credits-remaining") !== null) usage.daily_remaining = +h("x-daily-credits-remaining");
      if (h("x-credits-remaining") !== null) usage.monthly_remaining = +h("x-credits-remaining");
      if (res.ok) usage.credits += +(h("x-credit-cost") || 0);
      try { body = await res.json(); } catch { body = null; }
    } catch (e) {
      console.log(`  ${route} ${JSON.stringify(params)}: network error (${e.name})`);
      if (attempt < 3) { await sleep(5000 * attempt); continue; }
      return { status: 0, data: null };
    }
    if (res.ok) { usage.ok++; return { status: res.status, data: body && body.data !== undefined ? body.data : body }; }
    if (res.status === 429) {
      const ra = +(res.headers.get("retry-after") || 0);
      console.log(`  429 rate limited${ra ? ", retry-after " + ra + "s" : ""}`);
      if (ra > 600) { usage.stopped = "rate limited for " + ra + "s"; throw new BudgetStop(usage.stopped); }
      if (attempt < 4) { await sleep(Math.max(ra * 1000, 61000)); continue; }
      return { status: 429, data: null };
    }
    if (res.status === 402 || res.status === 403) { usage.stopped = "credits exhausted or key refused (" + res.status + ")"; throw new BudgetStop(usage.stopped); }
    if (res.status >= 500 && attempt < 3) { await sleep(8000 * attempt); continue; }
    return { status: res.status, data: null };
  }
}

// Page through a list route that returns { total, page, limit, <listKey>: [...] }.
async function getAll(route, params, listKey) {
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const r = await get(route, { ...params, page, limit: 200 });
    if (r.status !== 200 || !r.data) { if (page === 1) return null; break; }
    const items = r.data[listKey] || [];
    out.push(...items);
    if (!items.length || out.length >= (r.data.total || 0)) return { race_date: r.data.race_date, items: out };
  }
  return { race_date: null, items: out };
}

module.exports = { get, getAll, usage, BudgetStop, sleep };
