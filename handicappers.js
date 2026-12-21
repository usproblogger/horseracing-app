/*
 * AI handicappers: deterministic scoring personas.
 * One file, used by the GitHub Actions sweep (Node) and by the web page (browser), so both always agree.
 *
 * PRE-RACE FIELDS ONLY. Every persona reads only data that exists before the gates open:
 *   morning line, handicapping (speed/class, average pace, jockey-trainer record, snapshot, past results),
 *   Timeform pre-race items (stars, tissue price, flags, free pick), form figures, scratches.
 * Never read: current_odds, recent_odds, win_probability, favorite, favorite_rank.current_odds,
 *   results, pools, probables, will_pays, pool_grids, Timeform post-race report or beaten lengths.
 * Not used (paid DRF, skipped): Beyer figures, workouts.
 *
 * Each persona returns a 0-100 score per runner, scaled within the race (best in field = 100, worst = 0).
 * A persona with no usable data for a race, or no difference between runners, "passes" (no pick, no game).
 */
(function (root) {
  "use strict";

  const PERSONAS = [
    { key: "speed", name: "The Clocker", short: "Speed", about: "Speed figures: best, average and normalised speed ratings." },
    { key: "form", name: "The Class Act", short: "Form/Class", about: "Class ratings (last and average), recent finishes from the form figures, and career win/top-3 rate." },
    { key: "pace", name: "The Pace Setter", short: "Pace", about: "Average running position early, middle and late, adjusted for the race's pace shape (lone speed vs. a speed duel)." },
    { key: "barn", name: "The Barn Insider", short: "Jockey/Trainer", about: "Jockey-trainer combo record (shrunk toward average when the sample is small), hot/cold flags, jockey changes." },
    { key: "power", name: "The Power Rater", short: "Power", about: "Power rating, Timeform stars, Timeform tissue price and the free-pick order." },
    { key: "value", name: "The Value Hunter", short: "Value", about: "Fair win chance from the other five handicappers vs. the chance implied by the morning line. Likes overlays, ignores runners it gives under 8%." }
  ];

  const num = v => (v === null || v === undefined || v === "" || isNaN(+v)) ? null : +v;
  const pos = v => { const n = num(v); return n !== null && n > 0 ? n : null; };   // 0 means "no data" in these feeds

  // Scale raw values (higher = better) to 0..100 within the field. null stays null.
  function scale(vals) {
    const ok = vals.filter(v => v !== null);
    if (ok.length < 2) return vals.map(() => null);
    const lo = Math.min(...ok), hi = Math.max(...ok);
    if (hi - lo < 1e-9) return vals.map(() => null);
    return vals.map(v => v === null ? null : (v - lo) / (hi - lo) * 100);
  }
  // Fill missing components with the field's worst value so a runner with no data is not rewarded.
  function fillWorst(vals) {
    const ok = vals.filter(v => v !== null);
    if (!ok.length) return vals;
    const lo = Math.min(...ok);
    return vals.map(v => v === null ? lo : v);
  }
  // Weighted blend of several scaled components; components with no spread are skipped.
  function blend(parts) {
    const n = parts[0].vals.length;
    const scaled = parts.map(p => ({ w: p.w, s: scale(fillWorst(p.vals)) })).filter(p => p.s.some(v => v !== null));
    if (!scaled.length) return new Array(n).fill(null);
    const tw = scaled.reduce((a, p) => a + p.w, 0);
    return Array.from({ length: n }, (_, i) => scaled.reduce((a, p) => a + p.w * p.s[i], 0) / tw);
  }

  function mlDecimal(e) {
    const ml = e.morning_line || {};
    let d = num(ml.decimal);
    if (d === null && typeof ml.fractional === "string") {
      const m = ml.fractional.match(/^(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?$/);
      if (m) d = (+m[1]) / (m[2] ? +m[2] : 1) + 1;
    }
    return d && d > 1 ? d : null;
  }

  // Form figures read left (oldest) to right (most recent); "-" splits seasons; 0 = 10th or worse; letters = did not finish.
  function recentFinishes(ff) {
    if (!ff || typeof ff !== "string") return [];
    const out = [];
    for (const c of ff.replace(/[-/ ]/g, "")) {
      if (/[1-9]/.test(c)) out.push(+c); else if (c === "0") out.push(10); else out.push(11);
    }
    return out.slice(-3).reverse(); // most recent first
  }
  function formScore(ff) {
    const f = recentFinishes(ff);
    if (!f.length) return null;
    const w = [3, 2, 1];
    let s = 0, tw = 0;
    f.forEach((p, i) => { s += w[i] * (11 - Math.min(p, 11)) / 10; tw += w[i]; });
    return s / tw;
  }

  // Runners eligible for scoring: one per betting entry, scratches removed.
  function runnersOf(race) {
    const list = [];
    for (const e of (race.entries || [])) {
      for (const r of (e.runners || [])) {
        if (r.scratched) continue;
        list.push({ number: String(e.number), name: r.name, entry: e, runner: r, ml: mlDecimal(e) });
        break; // coupled entries: the first live runner represents the betting interest
      }
    }
    return list;
  }

  function score(race) {
    const R = runnersOf(race);
    const H = R.map(x => x.runner.handicapping || {});
    const sc = H.map(h => h.speed_and_class || {});
    const pace = H.map(h => h.average_pace || {});
    const jt = H.map(h => h.jockey_trainer || {});
    const snap = H.map(h => h.snapshot || {});
    const past = H.map(h => h.past_results || {});
    const tf = R.map(x => x.runner.timeform || {});
    const S = {};

    // 1. Speed
    S.speed = blend([
      { w: 0.5, vals: sc.map(s => pos(s.high_speed)) },
      { w: 0.3, vals: sc.map(s => pos(s.avg_speed)) },
      { w: 0.2, vals: sc.map(s => pos(s.normalised_speed_rating)) }
    ]);

    // 2. Form / class
    S.form = blend([
      { w: 0.25, vals: sc.map(s => pos(s.last_class_rating)) },
      { w: 0.15, vals: sc.map(s => pos(s.avg_class_rating)) },
      { w: 0.35, vals: R.map(x => formScore(x.runner.form_figures)) },
      { w: 0.25, vals: past.map((p, i) => {
          let st = num(p.starts), w = num(p.first), pl = num(p.second), sh = num(p.third);
          if (!st) { st = num(snap[i].horse_starts); w = num(snap[i].horse_wins); pl = 0; sh = 0; }
          if (!st) return null;
          const win = ((w || 0) + 1) / (st + 8), top3 = ((w || 0) + (pl || 0) + (sh || 0) + 3) / (st + 8);
          return 0.6 * win + 0.4 * top3;
        }) }
    ]);

    // 3. Pace: lower average position = closer to the lead. Shape decides what matters.
    const early = pace.map(p => pos(p.early));
    const speedCount = early.filter(v => v !== null && v <= 2.5).length;
    const wts = speedCount <= 1 ? [0.5, 0.25, 0.25] : speedCount >= 3 ? [0.15, 0.25, 0.6] : [0.3, 0.3, 0.4];
    S.pace = blend([
      { w: wts[0], vals: early.map(v => v === null ? null : -v) },
      { w: wts[1], vals: pace.map(p => pos(p.middle) === null ? null : -pos(p.middle)) },
      { w: wts[2], vals: pace.map(p => pos(p.finish) === null ? null : -pos(p.finish)) }
    ]);

    // 4. Jockey / trainer
    S.barn = blend([
      { w: 0.8, vals: jt.map(j => { const st = num(j.starts); if (!st) return null;
          const w = num(j.wins) || 0, itm = w + (num(j.places) || 0) + (num(j.shows) || 0);
          return 0.7 * (w + 1) / (st + 10) + 0.3 * (itm + 3) / (st + 10); }) },
      { w: 0.2, vals: R.map((x, i) => {
          const flags = (tf[i].flags || []).map(f => String(f).toLowerCase());
          let v = 0;
          flags.forEach(f => { if (/hot/.test(f)) v += 1; if (/cold/.test(f)) v -= 1; });
          if (x.runner.jockey_changed) v -= 0.5;
          return flags.length || x.runner.jockey_changed ? v : 0;
        }) }
    ]);

    // 5. Power
    const fp = R.map((x, i) => { const p = tf[i].free_pick || H[i].free_pick; const n = p ? num(p.number) : null; return n ? Math.max(0, 4 - n) : 0; });
    S.power = blend([
      { w: 0.45, vals: snap.map(s => pos(s.power_rating)) },
      { w: 0.15, vals: R.map(x => pos(x.runner.rating_stars)) },
      { w: 0.3, vals: tf.map(t => { const p = pos(t.tissue_price); return p ? 1 / p : null; }) },
      { w: 0.1, vals: fp.some(v => v > 0) ? fp : fp.map(() => null) }
    ]);

    // 6. Value: fair chance from the other five vs. morning-line chance
    const base = R.map((_, i) => { const v = ["speed", "form", "pace", "barn", "power"].map(k => S[k][i]).filter(x => x !== null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; });
    const mlp = R.map(x => x.ml ? 1 / x.ml : null);
    const mlSum = mlp.reduce((a, b) => a + (b || 0), 0);
    if (base.some(v => v !== null) && mlSum > 0) {
      const ex = base.map(b => b === null ? null : Math.exp(b / 25));
      const exSum = ex.reduce((a, b) => a + (b || 0), 0);
      const fair = ex.map(e => e === null ? null : e / exSum);
      let raw = fair.map((p, i) => (p === null || mlp[i] === null || p < 0.08) ? null : Math.log(p / (mlp[i] / mlSum)) + 2 * p);
      const okv = raw.filter(v => v !== null);
      const floor = okv.length ? Math.min(...okv) - 0.25 : null;
      raw = raw.map((v, i) => v !== null ? v : (fair[i] === null ? null : floor));
      S.value = okv.length >= 1 ? scale(raw) : R.map(() => null);
    } else S.value = R.map(() => null);

    const keys = PERSONAS.map(p => p.key);
    const rows = R.map((x, i) => {
      const s = {};
      keys.forEach(k => { s[k] = S[k][i] === null || S[k][i] === undefined ? null : Math.round(S[k][i]); });
      const have = keys.map(k => s[k]).filter(v => v !== null);
      return {
        number: x.number, name: x.name, ml: x.ml, ml_frac: (x.entry.morning_line || {}).fractional || null,
        jockey: x.runner.jockey || null, trainer: x.runner.trainer || null,
        scores: s, composite: have.length ? Math.round(have.reduce((a, b) => a + b, 0) / have.length) : null
      };
    });
    const picks = {};
    keys.concat(["composite"]).forEach(k => {
      const get = r => k === "composite" ? r.composite : r.scores[k];
      const cand = rows.filter(r => get(r) !== null);
      if (!cand.length || cand.every(r => get(r) === get(cand[0]))) { picks[k] = null; return; }
      cand.sort((a, b) => (get(b) - get(a)) || ((b.composite || 0) - (a.composite || 0)) || ((a.ml || 999) - (b.ml || 999)) || (parseInt(a.number) - parseInt(b.number)));
      picks[k] = { number: cand[0].number, name: cand[0].name, score: get(cand[0]), ml: cand[0].ml };
    });
    return { runners: rows, picks };
  }

  // Grade the picks against the official result. $2 win bet on each handicapper's top pick.
  function grade(race, scored) {
    const res = race.results;
    const fin = (res && res.finishers) || [];
    if (!fin.length) return null;
    const winners = fin.filter(f => +f.position === 1);
    const place = {}; fin.forEach(f => { place[String(f.number)] = +f.position; });
    // A pick scratched after it was scored is no game. (Harness results often list only the top finishers,
    // so "not in the finisher list" alone means it lost, not that it was scratched.)
    const scratchedNow = new Set();
    (race.entries || []).forEach(e => { const rs = e.runners || []; if (rs.length && rs.every(r => r.scratched)) scratchedNow.add(String(e.number)); });
    const out = {};
    Object.entries(scored.picks).forEach(([k, p]) => {
      if (!p) { out[k] = null; return; }
      if (scratchedNow.has(String(p.number))) { out[k] = { number: p.number, name: p.name, score: p.score, ml: p.ml, finish: null, result: null, note: "scratched after scoring: no game" }; return; }
      const w = winners.find(f => String(f.number) === String(p.number));
      const pay = w ? (num(w.win_payoff) || 0) : 0;
      out[k] = { number: p.number, name: p.name, score: p.score, ml: p.ml, finish: place[String(p.number)] || null,
        result: w ? "W" : "L", payoff: pay, net: +(pay - 2).toFixed(2), top3: (place[String(p.number)] || 99) <= 3 };
    });
    return out;
  }

  // Fair win chance and fair decimal odds implied by the Composite (same softmax the Value Hunter uses).
  function fairOdds(scored) {
    const ex = scored.runners.map(r => r.composite === null ? null : Math.exp(r.composite / 25));
    const sum = ex.reduce((a, b) => a + (b || 0), 0);
    return scored.runners.map((r, i) => ex[i] === null || !sum ? null : { number: r.number, p: ex[i] / sum, decimal: sum / ex[i] });
  }

  const DEFAULT_OPP = { min_games: 20, top_n: 2, high_score: 80, min_overlay: 0.2 };
  const fmtOdds = d => d ? (Math.round((d - 1) * 10) / 10) + "-1" : "?";

  // Which handicappers have done best (ROI on a flat $2 win bet) for this track, else this race type, else overall.
  function bestHandicappers(standings, track, typeName, opt) {
    const o = Object.assign({}, DEFAULT_OPP, opt || {});
    if (!standings) return { scope: null, list: [] };
    const keys = PERSONAS.map(p => p.key);
    const slices = [
      ["track " + track, standings.by_track && standings.by_track[track]],
      [(typeName || "this race type") + " races", standings.by_type && standings.by_type[typeName]],
      ["all races", standings.periods && standings.periods.all]
    ];
    for (const [scope, sl] of slices) {
      if (!sl) continue;
      const list = keys.map(k => Object.assign({ key: k, name: PERSONAS.find(p => p.key === k).name }, sl[k] || {}))
        .filter(x => x.games >= o.min_games && x.roi !== null).sort((a, b) => b.roi - a.roi || b.win_rate - a.win_rate);
      if (list.length) return { scope, list: list.slice(0, o.top_n) };
    }
    return { scope: null, list: [] };
  }

  // Opportunities for an upcoming race: a top handicapper for this track/type rates the horse highly AND the
  // live odds are longer than the fair odds implied by the Composite (an overlay). Live odds are used here on
  // purpose (this is a betting screen); grading never uses them.
  function opportunities(race, scored, standings, opt) {
    const o = Object.assign({}, DEFAULT_OPP, opt || {});
    const best = bestHandicappers(standings, race.track_code, (race.race_type || {}).name, o);
    const fair = fairOdds(scored);
    const odds = {};
    (race.entries || []).forEach(e => { if (e.current_odds && e.current_odds.decimal) odds[String(e.number)] = +e.current_odds.decimal; });
    const out = [];
    if (!best.list.length) return { scope: best.scope, best: [], items: out, note: "Not enough graded history yet (need " + o.min_games + "+ games per handicapper)." };
    scored.runners.forEach((r, i) => {
      const f = fair[i], live = odds[r.number] || null;
      if (!f || !live) return;
      const overlay = live / f.decimal - 1;
      const fans = best.list.filter(b => (r.scores[b.key] || 0) >= o.high_score);
      if (!fans.length || overlay < o.min_overlay) return;
      const why = fans.map(b => b.name + " (best on " + best.scope + ": " + b.w + "-" + b.l + ", ROI " + (b.roi > 0 ? "+" : "") + b.roi + "% over " + b.games + " games) rates #" + r.number + " " + r.name + " " + r.scores[b.key] + "/100").join("; ");
      out.push({
        number: r.number, name: r.name, live_odds: live, live_odds_text: fmtOdds(live), ml: r.ml,
        fair_odds: +f.decimal.toFixed(2), fair_odds_text: fmtOdds(f.decimal), fair_win_pct: +(100 * f.p).toFixed(1),
        overlay_pct: Math.round(100 * overlay), composite: r.composite,
        backers: fans.map(b => ({ key: b.key, name: b.name, score: r.scores[b.key], roi: b.roi, record: b.w + "-" + b.l, games: b.games })),
        reason: why + ". Composite " + r.composite + " means fair odds of " + fmtOdds(f.decimal) + " (" + (100 * f.p).toFixed(1) + "% win chance); live odds " + fmtOdds(live) + " pay " + Math.round(100 * overlay) + "% more than fair."
      });
    });
    out.sort((a, b) => b.overlay_pct - a.overlay_pct);
    return { scope: best.scope, best: best.list.map(b => ({ key: b.key, name: b.name, roi: b.roi, record: b.w + "-" + b.l, games: b.games })), items: out };
  }

  const H = { PERSONAS, score, grade, mlDecimal, runnersOf, fairOdds, bestHandicappers, opportunities, DEFAULT_OPP, fmtOdds, version: "1.0" };
  if (typeof module !== "undefined" && module.exports) module.exports = H; else root.Handicap = H;
})(typeof self !== "undefined" ? self : this);
