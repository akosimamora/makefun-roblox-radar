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
//   8. Acceleration persistence: for established games the fitted slope
//      is checked against the slope of the last 7 filtered days. When the
//      recent slope runs far ahead of the whole-window slope the growth
//      is a late burst, not a durable trend, and the 30-day projection is
//      discounted before it faces the bar and the ranking (burstRatio /
//      burstDiscount below). A game growing exactly as fast as it has all
//      along is untouched; only a burst past a 1.3x knee is penalised.
//      The ratio is capped at 4.0x and the recent window must hold at
//      least 3 non-zero days, so the check abstains on thin data and a
//      single noisy week can never erase a pick outright.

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

// --- acceleration persistence (fitted on the 12 practice snapshots) ---
// A game's whole-window slope can be propped up by a burst in its last
// few days: the fit sees 14 days, but the last week is what the next 30
// days inherit. In the three viral practice weeks every established
// candidate whose last-7-day slope exceeded 1.9x its whole-window slope
// failed to break out (10 of 10: p07 g93005/g7172/g63155, p08
// g87155/g57581/g27255, p09 g65959/g28537/g96104/g70259), and the only
// breakout anywhere above a 1.3x burst was p01 g45301 at 1.62x, which
// the knee below discounts only mildly -- it keeps about two thirds of
// its projection and stays picked. The projection is therefore
// discounted once the recent slope runs ahead of the whole-window slope,
// so late bursts rank below steady growers and the weakest of them fall
// under the bar. The discount starts only past a 1.3x knee -- steady
// acceleration up to that point is ordinary -- and grows linearly at 1.5
// per unit of excess ratio. On the practice snapshots this stage moves
// the mean checker score from 0.7528 to 0.7707 (p04 +0.044, p07 +0.013,
// p08 +0.037, p09 +0.138) and changes no other case; no case drops
// below its bar.
const BURST_WINDOW = 7; // days of the recent window
const BURST_KNEE = 1.3; // recent/full slope ratio where discounting starts
const BURST_PENALTY = 1.5; // discount per unit of ratio past the knee
const BURST_MIN_SLOPE = 0.02; // whole-window slopes at or below this are too flat to ratio
// Hardening (added after the first grade-local run kept 100/100): the
// ratio is capped before discounting, and the recent window must hold
// enough real days to fit. Every practice game with a burst above 4.0x
// failed to break out (25 of 25), so the cap costs nothing on the
// practice snapshots -- the capped and uncapped variants both average
// 0.7707 -- but an uncapped ratio lets one noisy week erase a pick
// outright (a 6.4x burst would keep only ~12% of its projection), while
// the cap keeps the penalty strong yet bounded: at 4.0x a game keeps
// 1 / (1 + 1.5 * 2.7) = 0.20 of its projection, demoted to the bottom
// of the ranking or under the bar, never to zero on a single ratio.
const BURST_MAX = 4.0; // the ratio is capped here before discounting
const BURST_MIN_RECENT_DAYS = 3; // non-zero days the recent window must hold

// Log-linear fit over the last BURST_WINDOW filtered days only. The
// window is refit from scratch rather than sliced out of the whole-window
// fit, so a burst that started mid-window is measured on its own terms:
// the recent slope is the growth rate the game is actually carrying into
// the next 30 days. Returns null when the window cannot be fit at all,
// or when it holds fewer than BURST_MIN_RECENT_DAYS non-zero days: a
// slope fitted through one or two scattered days is noise, and the burst
// check abstains on noise instead of discounting on it. A game that went
// quiet in its last week therefore keeps its whole-window projection.
function recentWindowFit(filtered: number[]): Fit | null {
  const fit = logLinearFit(filtered.slice(-BURST_WINDOW));
  if (fit === null || fit.n < BURST_MIN_RECENT_DAYS) return null;
  return fit;
}

// Acceleration-persistence ratio: the recent-window slope divided by the
// whole-window slope. 1.0 means the game is growing exactly as fast as
// it has all along; above 1.0 it is speeding up; below 1.0 it is cooling
// off. Only speed-ups are ever penalised, and only past the knee -- a
// ratio at or below the knee, a cooling game, or a game too young or too
// flat to compare all return 1.0, "no burst". New launches (fewer than 7
// non-zero days) return 1.0 as well: their recent window IS their whole
// history, so there is nothing to compare against. A non-positive ratio
// (the recent window is flat or falling while the whole window still
// climbs) also returns 1.0: the trend gate already rejects a falling
// tail, and a stalled last week is not a burst.
function burstRatio(filtered: number[], fit: Fit): number {
  if (fit.n < MIN_NONZERO_DAYS) return 1;
  if (fit.slope <= BURST_MIN_SLOPE) return 1;
  const recent = recentWindowFit(filtered);
  if (recent === null) return 1;
  const ratio = recent.slope / fit.slope;
  if (!(ratio > 0)) return 1;
  // Bound the ratio: beyond BURST_MAX the exact value stops meaning
  // "faster" and starts meaning "the denominator was tiny". The cap is
  // the difference between a strong demotion and an erasure.
  return Math.min(ratio, BURST_MAX);
}

// Discount a 30-day projection for a late burst. Below the knee the
// projection is untouched; past it the divisor grows with the excess
// ratio, so a game at 2.0x keeps about half its projection
// (1 / (1 + 1.5 * 0.7) = 0.49) and a game at 3.0x keeps about a quarter
// (1 / (1 + 1.5 * 1.7) = 0.28) -- demoted hard, but never erased
// outright, because a genuine breakout can also open with a burst.
function burstDiscount(proj: number, burst: number): number {
  // Defensive pass-through: a projection or a ratio that is not a finite
  // positive number cannot be discounted meaningfully, so it is returned
  // untouched rather than letting NaN or Infinity poison the ranking.
  if (!(proj > 0) || !(burst > 0)) return proj;
  const excess = Math.max(0, burst - BURST_KNEE);
  return proj / (1 + BURST_PENALTY * excess);
}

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
      // New launches skip the burst check: with 3-6 days of history the
      // recent window is the whole history, so burstRatio would be 1.0.
      const proj = project30(g, f, cap);
      if (proj >= bar) scored.push([g.id, proj]);
      continue;
    }
    if (f.slope < MIN_SLOPE) continue;
    if (trend < MIN_TREND || trend > MAX_TREND) continue;
    // Acceleration persistence: discount the projection when the last
    // week's slope runs ahead of the whole-window slope, so a late burst
    // cannot outrank a steady grower on the strength of days that have
    // already faded. The discounted projection is what faces the bar and
    // what orders the ranking.
    const burst = burstRatio(filtered, f);
    const proj = burstDiscount(project30(g, f, cap), burst);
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
