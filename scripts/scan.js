// Pre-race opportunity scan (OFF by default; see config/scan.json).
// Wakes every 5 minutes from the workflow. Pulls each upcoming race ONCE when its post time is
// minutes_before_post away, saves the full pre-race record (reused later by the results sweep, so the race
// is not pulled twice), scores it, and writes data/opportunities/today.json.
"use strict";

const fs = require("fs");
const path = require("path");
const C = require("./crawlora");
const H = require("../handicappers.js");
const S = require("./sweep.js");

const OUT = path.resolve(process.env.OUT_DIR || "out");
const DATA = path.join(OUT, "data");
const CFG = S.readJson(path.resolve(__dirname, "..", "config", "scan.json"), {});
const FORCE = process.env.FORCE_SCAN === "1";
const nowIso = () => new Date().toISOString();

async function notify(date, items) {
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (CFG.notify !== "issue" || !items.length || !token || !repo) return null;
  const api = (p, opt = {}) => fetch("https://api.github.com/repos/" + repo + p, { ...opt, headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json", "content-type": "application/json" } }).then(r => r.json());
  const title = "Opportunities " + date;
  const stateF = path.join(DATA, "opportunities", "issue.json");
  const st = S.readJson(stateF, {});
  let num = st.date === date ? st.number : null;
  const body = items.map(o => `**${o.track_name} R${o.race_number}** (post ${o.post_ct} CT): #${o.number} ${o.name}, live ${o.live_odds_text} vs fair ${o.fair_odds_text} (overlay +${o.overlay_pct}%)\n> ${o.reason}`).join("\n\n") +
    "\n\n_For entertainment only. Not betting or financial advice._";
  if (!num) {
    const res = await api("/issues", { method: "POST", body: JSON.stringify({ title, body: "Pre-race scan flags for " + date + " (US/CA). New flags are added as comments.\n\n" + body }) });
    if (res.number) { S.writeJson(stateF, { date, number: res.number }); return res.html_url; }
    console.log("Issue not opened: " + JSON.stringify(res).slice(0, 200)); return null;
  }
  const res = await api("/issues/" + num + "/comments", { method: "POST", body: JSON.stringify({ body }) });
  return res.html_url || null;
}

async function main() {
  if (!CFG.enabled && !FORCE) { console.log("Pre-race scan is disabled in config/scan.json (enabled: false). Nothing pulled, 0 credits."); return; }
  const ct = S.chicago();
  let today = S.readJson(path.join(DATA, "today.json"), null);
  if (!today || today.race_date !== ct.date) {
    // The morning card has not run for this date yet: read the card now (about 4-6 credits).
    const card = await S.loadCard();
    if (!card.race_date) { console.log("Could not read today's card"); process.exitCode = 1; return; }
    today = { race_date: card.race_date, races: card.races.map(r => ({ id: r.id, track: r.track_code, track_name: r.track_name, country: r.country, number: +r.number, post: r.post_time, status: (r.status || {}).code, type_name: (r.race_type || {}).name })) };
  }
  const date = today.race_date;
  const want = (CFG.tracks || ["ALL"]).map(t => String(t).toUpperCase());
  const all = want.includes("ALL");
  const [lo, hi] = CFG.minutes_before_post || [7, 17];
  const oppF = path.join(DATA, "opportunities", "today.json");
  let opp = S.readJson(oppF, null);
  if (!opp || opp.race_date !== date) {
    if (opp && opp.race_date) S.writeJson(path.join(DATA, "opportunities", opp.race_date + ".json"), opp);   // archive yesterday
    opp = { race_date: date, scanned: [], opportunities: [] };
  }
  const done = new Set(opp.scanned.map(s => s.id));
  const pullsToday = opp.scanned.length;
  const now = Date.now();
  const due = today.races.filter(r => (all || want.includes(r.track)) && r.status !== "RO" && !done.has(r.id) && r.post &&
    (Date.parse(r.post) - now) / 60000 >= lo - 2 && (Date.parse(r.post) - now) / 60000 <= hi);
  console.log(`${date} ${ct.label} CT: ${due.length} race(s) due (window ${lo}-${hi} min before post, tracks ${all ? "ALL" : want.join(",")})`);
  const standings = S.readJson(path.join(DATA, "standings.json"), null);
  const fresh = [];
  for (const r of due) {
    if (pullsToday + fresh.length >= (CFG.max_pulls_per_day || 600)) { console.log("max_pulls_per_day reached"); break; }
    let res;
    try { res = await C.get("/race", { track: r.track, number: r.number, include: "handicapping,timeform,pool_grids" }); }
    catch (e) { console.log("Stopped: " + e.message); break; }
    if (res.status !== 200 || !res.data) { console.log(`  ${r.id}: HTTP ${res.status}`); continue; }
    const d = res.data;
    S.writeFileGz(path.join(DATA, "prerace", date, r.id + ".json.gz"), { saved_at: nowIso(), source: "race", stage: "prerace", data: d });
    const scored = H.score(d);
    const o = H.opportunities(d, scored, standings, CFG);
    const comp = scored.picks.composite;
    opp.scanned.push({ id: r.id, track: r.track, track_name: d.track_name, race_number: +d.number, post: d.post_time, post_ct: S.ctLabel(d.post_time),
      at: nowIso(), mtp: d.mtp, type_name: (d.race_type || {}).name, scope: o.scope, best: o.best, note: o.note || null,
      composite_pick: comp ? { number: comp.number, name: comp.name, score: comp.score } : null, flagged: o.items.length });
    o.items.forEach(it => { const x = Object.assign({ race_id: r.id, track: r.track, track_name: d.track_name, race_number: +d.number, post: d.post_time, post_ct: S.ctLabel(d.post_time), scanned_at: nowIso(), mtp_at_scan: d.mtp, scope: o.scope }, it); opp.opportunities.push(x); fresh.push(x); });
    console.log(`  ${r.id}: scanned, ${o.items.length} opportunity(ies)${o.note ? " (" + o.note + ")" : ""}`);
  }
  opp.generated = nowIso(); opp.generated_ct = S.chicago().label;
  opp.settings = { tracks: all ? ["ALL"] : want, minutes_before_post: [lo, hi], min_games: CFG.min_games, top_n: CFG.top_n, high_score: CFG.high_score, min_overlay: CFG.min_overlay };
  opp.disclaimer = "For entertainment only. Not betting or financial advice.";
  S.writeJson(oppF, opp);
  if (fresh.length) { const url = await notify(date, fresh); if (url) console.log("Notified: " + url); }
  console.log(`Done: ${C.usage.calls} calls, ${C.usage.credits} credits; ${C.usage.monthly_remaining} left this month, ${C.usage.daily_remaining} today.`);
}

main();
