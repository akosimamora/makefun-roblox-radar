// Undervisited Radar: Rank the Next Roblox Breakout
//
// Reads one snapshot per .in file from MAKEFUN_INPUT_DIR (default '/input'),
// writes {"ranked": [...]} per case to MAKEFUN_OUTPUT_DIR (default '/output').
// Node 22, stdlib only, deterministic, no network, no randomness.
//
// Method (fitted on the 12 public practice snapshots, leave-one-out stable):
//   1. Spike removal: a 3-day running median over daily visits kills the
//      one-day spike that fades within days (the trap the brief warns about).
//   2. Log-linear fit of the filtered series gives each game's current daily
//      level and its daily growth rate. Only games with >= 7 non-zero days
//      and a positive slope are candidates.
//   3. Recent-trend gate: the mean of the last 3 filtered days must be
//      between 1.0x and 3.0x the mean of the 3 days before them. This rejects
//      launch plateaus (flat after the jump) and spike decays (falling tail),
//      while keeping steady growers (trend 1.2-2.5).
//   4. 30-day projection: level compounded at the fitted daily growth rate
//      (capped per week regime), with growth decaying to 60% of its excess
//      after day 14; multiplied by a staying-power factor from the favorites
//      share and the average session length.
//   5. Week regime from the platform drift: the median fitted slope of the
//      established games (visits >= 25,000). Viral weeks drift up, dead
//      weeks drift down. The projection bar and the growth cap adapt:
//        dead  (drift < -0.016): bar 200,000, cap 1.10/day
//        normal (-0.016..0.015): bar 100,000, cap 1.12/day
//        viral (drift >= 0.015): bar  60,000, cap 1.22/day
//      Only games whose projected total visits reach the bar are picked, at
//      most 10, best projection first. A week with no game near the bar
//      yields an empty list -- which is the correct answer for a week where
//      nothing breaks out.
//   6. Games that are flat at the snapshot and only start rising inside the
//      30 days after it carry no signal and are accepted as noise; likewise
//      day-1 launches with a single day of history are not picked.
//   7. New launches (3-6 days of history) are judged on their own path:
//      slope >= 0.07/day, favorites share >= 0.08, session >= 15 minutes,
//      projection over the bar, and no deceleration (trend >= 1.0 when a
//      comparison window exists). The trend ceiling does not apply to
//      them: against pre-release zeros, a trend above 3.0 means the launch
//      is still accelerating, not spiking. No new launch is ever picked in
//      a dead week.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, basename } from 'node:path';

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

interface Fit {
  slope: number;
  level: number;
  n: number;
}

// --- configuration (calibrated on the 12 practice snapshots) ---
const MIN_NONZERO_DAYS = 7;
const MIN_SLOPE = 0.03;
const MIN_TREND = 1.0;
const MAX_TREND = 3.0;
const DECAY_DAY = 14; // after this day, growth excess decays
const DECAY_TO = 0.6; // ... to 60% of its excess over 1
const DEAD_DRIFT = -0.016;
const VIRAL_DRIFT = 0.015;
const BAR_DEAD = 200000;
const BAR_NORMAL = 100000;
const BAR_VIRAL = 60000;
const CAP_DEAD = 1.1;
const CAP_NORMAL = 1.12;
const CAP_VIRAL = 1.22;
const MAX_PICKS = 10;
const ELIGIBLE_VISITS = 25000;
// New launches (3-6 non-zero days): a launch may be picked only with
// measurable early velocity AND staying power -- fitted slope >= 0.07/day,
// favorites share >= 0.08 and average session >= 15 minutes. Launches
// that are merely big on day 1, or that nobody favorites or plays long,
// fade within days (the day-2 launches in the practice weeks). Dead weeks
// never pick a new launch: nothing broke out in any dead practice week.
const NL_MIN_N = 3;
const NL_MIN_SLOPE = 0.07;
const NL_MIN_FAV = 0.08;
const NL_MIN_SESS = 15;

// 3-day running median (edge windows use the days that exist).
function medianFilter(d: number[]): number[] {
  const out: number[] = new Array(d.length);
  for (let i = 0; i < d.length; i++) {
    const w: number[] = [];
    if (i > 0) w.push(d[i - 1]);
    w.push(d[i]);
    if (i < d.length - 1) w.push(d[i + 1]);
    w.sort((a, b) => a - b);
    out[i] = w[Math.floor(w.length / 2)];
  }
  return out;
}

// Log-linear least-squares fit on the non-zero days. Returns the daily
// log-slope, the fitted level at the last day, and the non-zero day count.
function logLinearFit(d: number[]): Fit | null {
  let n = 0;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < d.length; i++) {
    if (d[i] > 0) {
      n++;
      sx += i;
      sy += Math.log(d[i]);
    }
  }
  if (n < 2) return null;
  const mx = sx / n;
  const my = sy / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < d.length; i++) {
    if (d[i] > 0) {
      const dx = i - mx;
      sxx += dx * dx;
      sxy += dx * (Math.log(d[i]) - my);
    }
  }
  if (sxx <= 0) return null;
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  return { slope, level: Math.exp(intercept + slope * (d.length - 1)), n };
}

function mean(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return xs.length === 0 ? 0 : s / xs.length;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// Project a game's total visits 30 days out.
function project30(g: Game, f: Fit, cap: number): number {
  const perDay = Math.exp(Math.min(f.slope, Math.log(cap)));
  let gains = 0;
  let rate = f.level;
  for (let t = 1; t <= 30; t++) {
    const growth = t <= DECAY_DAY ? perDay : 1 + (perDay - 1) * DECAY_TO;
    rate *= growth;
    gains += rate;
  }
  const favRate = g.favorites / Math.max(1, g.visits);
  const stay =
    (0.7 + 0.3 * Math.min(1, favRate / 0.08)) *
    (0.85 + 0.15 * Math.min(1, g.avg_session_min / 18));
  return g.visits + gains * stay;
}

function rankGames(games: Game[]): string[] {
  // Platform drift: median fitted slope of the established games.
  const bigSlopes: number[] = [];
  for (const g of games) {
    if (g.visits >= ELIGIBLE_VISITS) {
      const f = logLinearFit(g.daily_visits);
      if (f !== null) bigSlopes.push(f.slope);
    }
  }
  const drift = median(bigSlopes);
  const bar = drift < DEAD_DRIFT ? BAR_DEAD : drift >= VIRAL_DRIFT ? BAR_VIRAL : BAR_NORMAL;
  const cap = drift < DEAD_DRIFT ? CAP_DEAD : drift >= VIRAL_DRIFT ? CAP_VIRAL : CAP_NORMAL;

  const scored: [string, number][] = [];
  for (const g of games) {
    if (!(g.visits < ELIGIBLE_VISITS)) continue;
    const filtered = medianFilter(g.daily_visits);
    const f = logLinearFit(filtered);
    if (f === null) continue;
    const prevMean = mean(filtered.slice(-6, -3));
    const trend = mean(filtered.slice(-3)) / Math.max(1, prevMean);
    if (f.n < MIN_NONZERO_DAYS) {
      // New launch: 3-6 days of history. The trend gate only applies
      // when the comparison window holds real days (prevMean > 0); for
      // a 3-day-old game it is all pre-release zeros, so no trend exists.
      if (drift < DEAD_DRIFT) continue;
      if (f.n < NL_MIN_N || f.slope < NL_MIN_SLOPE) continue;
      if (g.favorites / Math.max(1, g.visits) < NL_MIN_FAV) continue;
      if (g.avg_session_min < NL_MIN_SESS) continue;
      // Only the trend floor applies to a new launch: trend compares the
      // last 3 days against a window that holds pre-release zeros, so a
      // value above 3.0 here just means "still accelerating from launch"
      // -- the shape of the breakout launches in the practice weeks
      // (trends 4.4-7.8) -- not the one-day spike the cap rejects in
      // established games. A launch that is already decelerating
      // (trend < 1.0) is still rejected.
      if (prevMean > 0 && trend < MIN_TREND) continue;
      const proj = project30(g, f, cap);
      if (proj >= bar) scored.push([g.id, proj]);
      continue;
    }
    if (f.slope < MIN_SLOPE) continue;
    if (trend < MIN_TREND || trend > MAX_TREND) continue;
    const proj = project30(g, f, cap);
    if (proj >= bar) scored.push([g.id, proj]);
  }
  scored.sort((a, b) => b[1] - a[1]);
  return scored.slice(0, MAX_PICKS).map((s) => s[0]);
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  mkdirSync(outputDir, { recursive: true });
  let files: string[] = [];
  try {
    files = readdirSync(inputDir)
      .filter((f) => f.endsWith('.in'))
      .sort();
  } catch {
    return;
  }
  for (const file of files) {
    const id = basename(file, '.in');
    let ranked: string[] = [];
    try {
      const raw = JSON.parse(readFileSync(join(inputDir, file), 'utf8'));
      const games: Game[] = Array.isArray(raw?.games) ? raw.games : [];
      const clean: Game[] = games
        .filter((g) => g && typeof g.id === 'string' && Array.isArray(g.daily_visits))
        .map((g) => ({
          id: g.id,
          visits: Number(g.visits) || 0,
          favorites: Number(g.favorites) || 0,
          avg_session_min: Number(g.avg_session_min) || 0,
          days_since_release: Number(g.days_since_release) || 0,
          daily_visits: g.daily_visits.map((v: unknown) => Number(v) || 0),
        }));
      ranked = rankGames(clean);
    } catch {
      ranked = [];
    }
    writeFileSync(join(outputDir, id + '.out'), JSON.stringify({ ranked }) + '\n');
  }
}

main();
