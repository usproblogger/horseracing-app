// Horse racing data job. Runs in GitHub Actions; writes into OUT_DIR (a checkout of the `data` branch).
//
//   node scripts/sweep.js card      today's US + Canadian tracks and races only (about 4-6 credits)
//   node scripts/sweep.js evening   card + pull every official race not yet saved (2 credits each)
//   node scripts/sweep.js late      same as evening, then flag races still missing and open a GitHub issue
//
// Scheduled runs pass GATE=1: the job checks the America/Chicago clock and exits if it is not its window,
// which lets two UTC crons cover both CST and CDT. Manual runs skip the gate.
"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const C = require("./crawlora");
const H = require("../handicappers.js");

const MODE = process.argv[2] || "card";
const OUT = path.resolve(process.env.OUT_DIR || "out");
const DATA = path.join(OUT, "data");
const COUNTRIES = ["USA", "CAN"];
const INCLUDE = "handicapping,timeform,pool_grids";
const MAX_RACE_PULLS = +(process.env.MAX_RACE_PULLS || 900);   // per run; about 1,800 credits at most
const nowIso = () => new Date().toISOString();

function chicago(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour, minute: +p.minute, label: `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}` };
}
const ctLabel = iso => iso ? chicago(new Date(iso)).label : null;

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const writeJson = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); };
const raceFile = (date, id) => path.join(DATA, "races", date, id + ".json.gz");
const isPseudoTrack = t => /pick\s*\d|\bP\d\b/i.test(t.name || "") || /pick\s*\d/i.test(t.short_name || "");

function gate() {
  if (process.env.GATE !== "1") return true;
  const ct = chicago();
  if (MODE === "evening") return ct.hour >= 18 && ct.hour <= 20;
  if (MODE === "late") return ct.hour === 23;
  return true;
}

async function loadCard() {
  const tracks = [], races = [];
  let raceDate = null;
  for (const country of COUNTRIES) {
    const t = await C.getAll("/tracks", { country }, "tracks");
    if (t) { tracks.push(...t.items); raceDate = raceDate || t.race_date; }
    const r = await C.getAll("/races", { country }, "races");
    if (r) { races.push(...r.items); raceDate = raceDate || r.race_date; }
  }
  const real = tracks.filter(t => !isPseudoTrack(t));
  const pseudo = new Set(tracks.filter(isPseudoTrack).map(t => t.code));
  return { race_date: raceDate, tracks: real, races: races.filter(r => !pseudo.has(r.track_code) && !isPseudoTrack({ name: r.track_name })) };
}

// Compact history row for one saved race: scores from pre-race fields, graded against the result.
function summarize(rec) {
  const d = rec.data;
  const scored = H.score(d);
  const graded = rec.source === "race" ? H.grade(d, scored) : null;
  const fin = (d.results && d.results.finishers) || [];
  const place = {}; fin.forEach(f => { place[String(f.number)] = +f.position; });
  const finalOdds = {}; (d.entries || []).forEach(e => { finalOdds[String(e.number)] = e.current_odds ? (e.current_odds.decimal || null) : (e.final_odds && e.final_odds.decimal) || null; });
  if (rec.merged) Object.keys(finalOdds).forEach(k => { finalOdds[k] = null; });
  const w = fin.find(f => +f.position === 1);
  if (rec.merged && w && w.win_payoff) finalOdds[String(w.number)] = +(w.win_payoff / 2).toFixed(2);
  return {
    id: d.id || `${d.track_code}-${d.number}`, date: d.race_date, track: d.track_code, track_name: d.track_name, country: d.country,
    number: +d.number, post: d.post_time, post_ct: ctLabel(d.post_time), type: (d.race_type || {}).code, type_name: (d.race_type || {}).name,
    surface: (d.surface || {}).name, distance: d.distance, purse: d.purse, class: (d.race_class || {}).name, field: scored.runners.length,
    source: rec.merged ? "prerace+results" : rec.source, graded: !!graded, status: fin.length ? "official" : (d.results ? "no contest" : "results only"),
    winner: w ? { number: String(w.number), name: w.runner, odds: finalOdds[String(w.number)] || null, payoff: w.win_payoff || null } : null,
    picks: graded || Object.fromEntries(Object.entries(scored.picks).map(([k, p]) => [k, p ? { ...p, result: null } : null])),
    h: scored.runners.map(r => [r.number, r.name, r.ml, finalOdds[r.number] || null, place[r.number] || null,
      ...H.PERSONAS.map(p => r.scores[p.key]), r.composite])
  };
}

function rebuildDay(date) {
  const dir = path.join(DATA, "races", date);
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith(".json.gz")).sort()) {
    try { rows.push(summarize(JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, f))).toString()))); }
    catch (e) { console.log("  could not summarize " + f + ": " + e.message); }
  }
  rows.sort((a, b) => (a.post || "").localeCompare(b.post || "") || a.track.localeCompare(b.track) || a.number - b.number);
  writeJson(path.join(DATA, "days", date + ".json"), { date, generated: nowIso(), handicappers_version: H.version, races: rows });
  return rows;
}

function standings() {
  const idx = readJson(path.join(DATA, "days", "index.json"), { days: [] });
  const keys = H.PERSONAS.map(p => p.key).concat(["composite"]);
  const today = chicago().date;
  const dayMs = 864e5, t0 = Date.parse(today + "T12:00:00Z");
  const blank = () => Object.fromEntries(keys.map(k => [k, { games: 0, w: 0, l: 0, top3: 0, staked: 0, returned: 0, win_odds: [], streak: 0, best_streak: 0 }]));
  const buckets = { all: blank(), d30: blank(), d7: blank(), today: blank() };
  const byType = {}, byTrack = {};
  let races = 0;
  for (const d of idx.days.map(x => x.date).sort()) {
    const day = readJson(path.join(DATA, "days", d + ".json"), { races: [] });
    const age = Math.round((t0 - Date.parse(d + "T12:00:00Z")) / dayMs);
    for (const r of day.races) {
      if (!r.graded) continue;
      races++;
      const targets = [buckets.all];
      if (age < 30) targets.push(buckets.d30);
      if (age < 7) targets.push(buckets.d7);
      if (age === 0) targets.push(buckets.today);
      const tn = r.type_name || r.type || "Other";
      targets.push(byType[tn] = byType[tn] || blank());
      targets.push(byTrack[r.track] = byTrack[r.track] || Object.assign(blank(), { _name: r.track_name }));
      for (const k of keys) {
        const p = r.picks[k];
        if (!p || !p.result) continue;
        for (const b of targets) {
          const s = b[k];
          s.games++; s.staked += 2; s.returned += p.payoff || 0;
          if (p.result === "W") { s.w++; if (r.winner && r.winner.odds) s.win_odds.push(r.winner.odds); } else s.l++;
          if (p.top3) s.top3++;
        }
        const s = buckets.all[k];
        s.streak = p.result === "W" ? s.streak + 1 : 0; s.best_streak = Math.max(s.best_streak, s.streak);
      }
    }
  }
  const fin = b => Object.fromEntries(Object.entries(b).filter(([k]) => !k.startsWith("_")).map(([k, s]) => [k, {
    games: s.games, w: s.w, l: s.l,
    win_rate: s.games ? +(100 * s.w / s.games).toFixed(1) : null,
    top3_rate: s.games ? +(100 * s.top3 / s.games).toFixed(1) : null,
    roi: s.staked ? +(100 * (s.returned - s.staked) / s.staked).toFixed(1) : null,
    net: +(s.returned - s.staked).toFixed(2),
    avg_win_odds: s.win_odds.length ? +(s.win_odds.reduce((a, b) => a + b, 0) / s.win_odds.length).toFixed(2) : null,
    best_streak: s.best_streak
  }]));
  writeJson(path.join(DATA, "standings.json"), {
    generated: nowIso(), generated_ct: chicago().label, graded_races: races, personas: H.PERSONAS,
    periods: Object.fromEntries(Object.entries(buckets).map(([k, b]) => [k, fin(b)])),
    by_type: Object.fromEntries(Object.entries(byType).map(([k, b]) => [k, fin(b)])),
    by_track: Object.fromEntries(Object.entries(byTrack).map(([k, b]) => [k, { name: b._name, ...fin(b) }]))
  });
}

function updateIndex(date, rows) {
  const f = path.join(DATA, "days", "index.json");
  const idx = readJson(f, { days: [] });
  idx.days = idx.days.filter(x => x.date !== date);
  if (rows.length) idx.days.push({ date, races: rows.length, graded: rows.filter(r => r.graded).length });
  idx.days.sort((a, b) => b.date.localeCompare(a.date));
  idx.generated = nowIso();
  writeJson(f, idx);
}

// When the pre-race scan already pulled this race (full record, pre-race fields), reuse it: add the official
// result from the `results` list route (2 credits for up to 200 races) instead of pulling the race again.
const resultsCache = {};
async function officialResult(date, r) {
  const c = r.country || "USA";
  if (!resultsCache[c]) {
    const all = await C.getAll("/results", { country: c }, "results");
    resultsCache[c] = {};
    if (all && all.race_date === date) all.items.forEach(x => { resultsCache[c][x.id] = x; });
  }
  return resultsCache[c][r.id] || null;
}
async function fromPrerace(date, r) {
  const f = path.join(DATA, "prerace", date, r.id + ".json.gz");
  if (!fs.existsSync(f)) return false;
  const pre = JSON.parse(zlib.gunzipSync(fs.readFileSync(f)).toString());
  const off = await officialResult(date, r);
  if (!off || !off.results || !(off.results.finishers || []).length) return false;
  const d = Object.assign({}, pre.data, { status: off.status, results: off.results, mtp: 0 });
  writeFileGz(raceFile(date, r.id), { saved_at: nowIso(), source: "race", merged: true, prerace_at: pre.saved_at,
    note: "Pre-race record from the scan (odds as of the scan) + official result from /results", endpoint: "/fanduel/racing/race + /fanduel/racing/results", data: d });
  return true;
}

async function pullRace(date, r) {
  try { if (await fromPrerace(date, r)) return { ok: true, merged: true }; } catch (e) { console.log("  prerace merge failed for " + r.id + ": " + e.message); }
  const res = await C.get("/race", { track: r.track_code, number: r.number, include: INCLUDE });
  if (res.status !== 200 || !res.data) return { ok: false, why: "HTTP " + res.status };
  const d = res.data;
  if (d.race_date && d.race_date !== date) return { ok: false, why: "race_date changed to " + d.race_date };
  if (!d.results || !(d.results.finishers || []).length) {
    if ((d.status || {}).code !== "RO") return { ok: false, why: "not official yet (" + ((d.status || {}).name || "?") + ")" };
  }
  const rec = { saved_at: nowIso(), source: "race", endpoint: "/fanduel/racing/race", include: INCLUDE, data: d };
  fs.mkdirSync(path.dirname(raceFile(date, r.id)), { recursive: true });
  fs.writeFileSync(raceFile(date, r.id), zlib.gzipSync(JSON.stringify(rec), { level: 9 }));
  return { ok: true };
}

// Races missed on an earlier day: the `race` route only serves today's card, so fall back to `past-race`
// (1 credit, results + entries + morning line and final odds, but no handicapping fields: saved, not graded).
async function catchUp(missing) {
  const fixed = [];
  for (const [date, ids] of Object.entries(missing.dates || {})) {
    if (date >= chicago().date) continue;
    const left = [];
    for (const id of ids) {
      const [track, number] = id.split("-");
      if (fs.existsSync(raceFile(date, id))) continue;
      const r = await C.get("/past-race", { date, track, number });
      if (r.status === 200 && r.data) {
        writeFileGz(raceFile(date, id), { saved_at: nowIso(), source: "past-race", endpoint: "/fanduel/racing/past-race", data: { ...r.data, id, track_code: r.data.track_code || track, number: r.data.number || number, race_date: r.data.race_date || date } });
        fixed.push(date + " " + id);
      } else left.push(id);
    }
    if (left.length) missing.dates[date] = left; else delete missing.dates[date];
    rebuildDayAndIndex(date);
  }
  return fixed;
}
function writeFileGz(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, zlib.gzipSync(JSON.stringify(o), { level: 9 })); }
function rebuildDayAndIndex(date) { updateIndex(date, rebuildDay(date)); }

async function githubIssue(title, body, missing) {
  const token = process.env.GITHUB_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) { console.log("No GITHUB_TOKEN: issue not opened.\n" + title + "\n" + body); return; }
  const api = (p, opt = {}) => fetch("https://api.github.com/repos/" + repo + p, { ...opt, headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json", "content-type": "application/json" } }).then(r => r.json());
  const res = await api("/issues", { method: "POST", body: JSON.stringify({ title, body }) });
  console.log(res.html_url ? "Opened issue " + res.html_url : "Issue not opened: " + JSON.stringify(res).slice(0, 300));
  if (res.number) missing.issues = Object.assign(missing.issues || {}, { [title]: res.number });
}

async function main() {
  if (!gate()) { console.log(`Outside the ${MODE} window on the Chicago clock (${chicago().label} CT); nothing to do.`); return; }
  fs.mkdirSync(DATA, { recursive: true });
  const started = nowIso();
  const log = { at: started, at_ct: chicago().label, mode: MODE, saved: 0, failed: [], missing: [], caught_up: [], note: null };
  const missingF = path.join(DATA, "missing.json");
  const missing = readJson(missingF, { dates: {} });
  try {
    const card = await loadCard();
    if (!card.race_date) throw new Error("Could not read today's card");
    const date = card.race_date;
    const saved = new Set(fs.existsSync(path.join(DATA, "races", date)) ? fs.readdirSync(path.join(DATA, "races", date)).map(f => f.replace(".json.gz", "")) : []);

    if (MODE !== "card") {
      // 1) earlier days' misses via past-race
      if (MODE === "evening") log.caught_up = await catchUp(missing);
      // 2) every official race not yet saved, with retries
      let todo = card.races.filter(r => (r.status || {}).code === "RO" && !saved.has(r.id));
      console.log(`${date}: ${card.races.length} US/CA races on the card, ${saved.size} saved, ${todo.length} official to pull`);
      let pulls = 0;
      for (let round = 1; round <= 3 && todo.length; round++) {
        if (round > 1) { console.log(`Retry round ${round} for ${todo.length} race(s) in 60 s`); await C.sleep(60000); }
        const next = [];
        for (const r of todo) {
          if (pulls >= MAX_RACE_PULLS) { next.push(r); continue; }
          pulls++;
          const res = await pullRace(date, r);
          if (res.ok) { saved.add(r.id); log.saved++; console.log(`  saved ${r.id}${res.merged ? " (pre-race scan + results)" : ""}`); }
          else { console.log(`  miss ${r.id}: ${res.why}`); next.push(Object.assign(r, { why: res.why })); }
        }
        todo = next;
      }
      log.failed = todo.map(r => r.id + " (" + r.why + ")");
    }

    // today.json for the live view
    const todayRows = card.races.map(r => ({
      id: r.id, track: r.track_code, track_name: r.track_name, country: r.country, number: +r.number,
      post: r.post_time, post_ct: ctLabel(r.post_time), mtp: r.mtp, status: (r.status || {}).code, status_name: (r.status || {}).name,
      type: (r.race_type || {}).code, type_name: (r.race_type || {}).name, surface: (r.surface || {}).name, class: (r.race_class || {}).name,
      distance: r.distance, purse: r.purse, field: r.runner_count, saved: saved.has(r.id)
    })).sort((a, b) => a.track.localeCompare(b.track) || a.number - b.number);
    writeJson(path.join(DATA, "today.json"), {
      race_date: date, generated: nowIso(), generated_ct: chicago().label, mode: MODE,
      tracks: card.tracks.map(t => ({ code: t.code, name: t.name, country: t.country, state: t.state || null, city: t.city || null,
        races: t.number_of_races, types: t.race_types, finished: t.is_finished })).sort((a, b) => a.name.localeCompare(b.name)),
      races: todayRows
    });
    rebuildDayAndIndex(date);
    const oppF = path.join(DATA, "opportunities", "today.json");
    if (!fs.existsSync(oppF)) writeJson(oppF, { race_date: date, generated: nowIso(), scanned: [], opportunities: [],
      note: "The pre-race scan is off (config/scan.json enabled: false). Opportunities are filled only when it runs; tap-to-refresh on the page computes them live." });

    // 3) the late sweep flags anything still missing whose post time has passed
    if (MODE === "late") {
      const cutoff = Date.now() - 30 * 60000;
      const gone = todayRows.filter(r => !r.saved && r.post && Date.parse(r.post) < cutoff);
      log.missing = gone.map(r => r.id + " (" + (r.status_name || r.status) + ")");
      if (gone.length) {
        missing.dates[date] = [...new Set([...(missing.dates[date] || []), ...gone.map(r => r.id)])];
        await githubIssue(`Missing races ${date}: ${gone.length} not saved`,
          `The late sweep (${chicago().label} CT) finished with ${gone.length} US/CA race(s) not saved for ${date}:\n\n` +
          gone.map(r => `- ${r.id} ${r.track_name} race ${r.number}, post ${r.post_ct} CT, status ${r.status_name || r.status}`).join("\n") +
          `\n\nThe next evening sweep retries them through the \`past-race\` route (results only, not graded, 1 credit each).` +
          `\nCredits left: ${C.usage.monthly_remaining} this month, ${C.usage.daily_remaining} today.`, missing);
      }
    }
  } catch (e) {
    log.note = (e instanceof C.BudgetStop ? "Stopped: " : "Error: ") + e.message;
    console.log(log.note);
    if (MODE === "late" || e instanceof C.BudgetStop) await githubIssue(`Sweep problem ${chicago().date}: ${e.message}`.slice(0, 120),
      `The ${MODE} sweep at ${chicago().label} CT stopped: ${e.message}\nSaved before stopping: ${log.saved}.\nCredits left: ${C.usage.monthly_remaining} this month, ${C.usage.daily_remaining} today.`, missing);
  }
  writeJson(missingF, missing);
  standings();
  const usageF = path.join(DATA, "usage.json");
  const u = readJson(usageF, { runs: [] });
  u.runs.unshift({ ...log, calls: C.usage.calls, credits: C.usage.credits, daily_remaining: C.usage.daily_remaining, monthly_remaining: C.usage.monthly_remaining, stopped: C.usage.stopped });
  u.runs = u.runs.slice(0, 300);
  writeJson(usageF, u);
  console.log(`Done: ${log.saved} saved, ${log.failed.length} failed, ${C.usage.calls} calls, ${C.usage.credits} credits; ${C.usage.monthly_remaining} left this month, ${C.usage.daily_remaining} today.`);
  if (log.note && !log.note.startsWith("Stopped")) process.exitCode = 1;
}

if (require.main === module) main();
module.exports = { rebuildDayAndIndex, standings, summarize, isPseudoTrack, chicago, loadCard, readJson, writeJson, writeFileGz, ctLabel };
