# Horse Racing: Handicapper Edge

**Live site:** https://usproblogger.github.io/horseracing-app/

US and Canadian horse racing (thoroughbred, harness, quarter horse) scored by six AI "handicappers".
Every race is a game: each handicapper scores every horse from **pre-race data only**, its top pick is graded W/L
against the official result, and the W-L history builds up for every race, every day.

> **Not financial or betting advice. For entertainment only.** Scores are automated opinions from public data and
> can be wrong, late or incomplete. Past results do not predict future results. Problem gambling help: 1-800-GAMBLER.

## What's on the page

| Tab | What it shows |
|---|---|
| **Today** | Today's US/CA tracks and races (post time in Central, status, breed, purse, field). Open a race: saved races show the full record (morning line, final odds, every handicapper's score, Composite, finish, win/place/show, every payoff, pools, will-pays). Upcoming races have **Refresh live odds** (2 credits per tap, "please wait" message while it loads). Every column sorts on tap. |
| **Opportunities** | Horses flagged by the pre-race scan (when it's on) — see below. Refreshed races are flagged live on the Today tab too. |
| **History (W-L)** | One row per finished race: winner, final odds, $2 win payoff, and each handicapper's pick, score and W/L, Composite last. Tap a race for every horse's scores. Sortable by odds, payoff, any handicapper's score, Composite. Filters by track, breed, result. |
| **Standings** | Per handicapper: games, W-L, win %, top-3 %, ROI, net $ on a flat $2 win bet, average winner odds, best streak. Today / 7 days / 30 days / all time, or by breed or track. Sortable; Composite always last. |

## The handicappers (`handicappers.js`)

One file used by both the scheduled jobs (Node) and the page (browser), so scores always match.

| Handicapper | Reads |
|---|---|
| The Clocker (Speed) | best, average and normalised speed ratings |
| The Class Act (Form/Class) | last and average class rating, last three finishes from form figures, career win/top-3 rate |
| The Pace Setter (Pace) | average running position early/middle/late, weighted by the race's pace shape |
| The Barn Insider (Jockey/Trainer) | jockey-trainer combo record (shrunk toward average for small samples), hot/cold flags, jockey change |
| The Power Rater (Power) | power rating, Timeform stars, Timeform tissue price, free-pick order |
| The Value Hunter (Value) | fair chance from the other five vs. the morning line's implied chance (overlays) |
| **Composite** (last column) | the average of all six |

Scores are 0-100 within each race. **Never used for scores:** live/final odds, odds history, win probability, favorite
flags, results, pools, probables, will-pays, Timeform post-race notes. Beyer figures and workouts are not used (paid DRF data).
A handicapper with no usable data for a race "passes" (no game). Grading: W if the top pick wins; ROI uses the $2 win payoff.
A pick that was scratched after scoring is no game.

## Data flow

```
Crawlora API (FanDuel Racing / TVG data)
   │  key = Actions secret CRAWLORA_API_KEY  (never in code or the page)
   ▼
GitHub Actions ── race-data.yml ─────────► data branch ──► GitHub Pages (index.html + data/)
   │   card: /tracks + /races (USA, CAN)           data/today.json            today's card
   │   sweeps: /race?include=handicapping,          data/races/DATE/ID.json.gz full record of every race
   │           timeform,pool_grids per finished     data/days/DATE.json        scored + graded summary
   │           race, once                           data/standings.json        W-L by handicapper
   │                                                data/usage.json            credits per run
   │                                                data/missing.json          races not saved yet
   └─ prerace-scan.yml (OFF) ───────────────►     data/prerace/DATE/ID.json.gz, data/opportunities/today.json

Browser "Refresh" ──► Cloudflare Worker horseracing-proxy (key held as a Worker secret)
                      only /race?track=XXX&number=N, cached 60 s, per-minute limits
```

The `race` route only serves **today's card** (other dates 404), so results must be saved the same day.
Races missed by both sweeps are retried the next evening through the `past-race` route (1 credit, results and
odds but no handicapping fields, so they are saved but not graded), and an issue lists them.

## Schedules (`.github/workflows/race-data.yml`)

Cron runs in UTC. Each sweep has a CST cron and a CDT cron; the script checks the America/Chicago clock and only
the one inside its window does anything, so daylight saving needs no edits.

| Run | UTC cron | Central time | Does |
|---|---|---|---|
| Morning card | `30 15 * * *` | 9:30 am CST / 10:30 am CDT | today's tracks and races (~4-6 credits) |
| Evening sweep | `15 0 * * *` (CST), `15 23 * * *` (CDT) | 6:15 pm CT (window 6:00-8:59 pm) | earlier days' misses via past-race, then every official race not yet saved |
| Late sweep | `15 5 * * *` (CST), `15 4 * * *` (CDT) | 11:15 pm CT (window 11:00-11:59 pm) | West Coast and late harness races not yet saved; flags what is still missing |

Each sweep pulls only races not already saved, retries misses twice within the run (60 s apart), and keeps to
12 requests/minute (the plan allows 15; the rest is left for the Refresh button). If the late sweep ends with
races missing, or a run stops on the credit guard, **it opens a GitHub issue** (GitHub emails the repo owner).
Run any mode by hand from Actions → *Race data* → *Run workflow*.

## Credit budget (Crawlora Starter: 20,000 credits/month, 5,000/day cap, 15 requests/min, hard limit)

| Item | Credits |
|---|---|
| One finished race (`race`, with handicapping/timeform/pool_grids) | 2 |
| Card (tracks + races for USA and CAN) | ~4-6 per run, 3 runs a day |
| One Refresh tap | 2 (repeat taps on the same race within 60 s are free, from the cache) |
| One missed race via `past-race` | 1 |

US+CA run roughly 100-400 races a day (fewer in winter), so the sweeps use about **7k-24k a month**
(target 16-25k max). Guards: the job stops when fewer than 300 credits remain for the day or the month
(`DAILY_RESERVE`, `MONTHLY_RESERVE`), and caps one run at 900 race pulls. Each run's usage is logged in `data/usage.json`.

## Pre-race opportunity scan (OFF by default)

`config/scan.json` controls it:

```json
{ "enabled": false, "tracks": ["ALL"], "minutes_before_post": [7, 17],
  "min_games": 20, "top_n": 2, "high_score": 80, "min_overlay": 0.2, "notify": "issue", "max_pulls_per_day": 600 }
```

* `tracks`: `["ALL"]` for every US/CA track, or codes like `["GP", "OP", "WBS"]`.
* The workflow (`prerace-scan.yml`) wakes every 5 minutes from about 9 am to 1 am Central and pulls each due race
  **once** when it is 7-17 minutes from post. GitHub may start scheduled runs a few minutes late, so some races can be missed.
* **Opportunity rule:** among the handicappers with at least `min_games` graded games, take the `top_n` best by ROI for
  that track (else that breed, else all races). A horse is flagged when one of them scores it ≥ `high_score` **and**
  its live odds beat the fair odds implied by the Composite by at least `min_overlay` (0.2 = 20%). The reason is written out.
* Output: `data/opportunities/today.json` (public: https://raw.githubusercontent.com/usproblogger/horseracing-app/data/data/opportunities/today.json, also https://usproblogger.github.io/horseracing-app/data/opportunities/today.json).
  With `notify: "issue"`, new flags are posted as comments on one issue per day so GitHub emails you.
* **The pre-race pull is reused:** when the results sweep finds a scanned race, it adds the official result from one
  `/results` call (2 credits for up to 200 races) instead of pulling the race again. Pools and odds in that record are as
  of the scan; the result and payoffs are official.
* To turn it on: set `"enabled": true` in `config/scan.json`, then in Actions enable the *Pre-race opportunity scan* workflow
  (it is disabled there too, so it doesn't run every 5 minutes for nothing).

Budget note: one pull per race before post plus one per race after would be ~32-50k credits/month (above Starter).
Because of the reuse above, scanning ALL tracks costs about the same as the sweeps alone plus a few `/results` calls,
**but** any race the scan misses still costs its normal 2-credit sweep pull, and Refresh taps come on top. Watch `data/usage.json` for a week before deciding.

## Refresh proxy (Cloudflare Worker, `worker/worker.js`)

`https://horseracing-proxy.usproblogger.workers.dev/race?track=GP&number=5` — holds the Crawlora key as the Worker secret
`CRAWLORA_API_KEY`, allows only that route, caches each race 60 s, and limits upstream calls (3/min per instance) and
taps per visitor (6/min). `/health` shows whether the secret is set. `worker.yml` (manual or on changes under `worker/`)
re-deploys the code and copies the key from this repo's `CRAWLORA_API_KEY` secret into the Worker, using the repo secret
`CLOUDFLARE_API_TOKEN`.

## Important: GitHub pauses schedules after 60 days

GitHub disables scheduled workflows in a public repo after **60 days without repository activity**. The bot's commits to
the `data` branch may not count. If the schedule stops, GitHub emails you; re-enable it under Actions (or push any commit to `main`).

## Files

* `index.html`, `config.js`, `handicappers.js` — the page (copied to the `data` branch on every run)
* `scripts/sweep.js` — card + results sweeps; `scripts/scan.js` — pre-race scan; `scripts/crawlora.js` — API client (rate limit, retries, credit guard)
* `config/scan.json` — scan settings
* `worker/worker.js` — Cloudflare Worker
* `.github/workflows/` — `race-data.yml`, `prerace-scan.yml`, `worker.yml`
