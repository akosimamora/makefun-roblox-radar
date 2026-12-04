# Undervisited Radar: Rank the Next Roblox Breakout

A forecaster for make.fun's **Undervisited Radar** bounty: given one snapshot
of Roblox game records, rank the under-25,000-visit games most likely to pass
100,000 visits within the next 30 days. Written in TypeScript for Node 22,
stdlib only, deterministic, offline, no dependencies.

## How it works

1. **Spike removal.** A 3-day running median over each game's daily visits
   kills the one-day spike that fades within days — the trap the brief warns
   about. A spike at the end of the window would otherwise fake a huge
   growth rate in any log-linear fit.
2. **Growth fit.** A log-linear least-squares fit of the median-filtered
   series gives each game's current daily level and daily growth rate.
   Candidates need at least 7 non-zero days and a positive slope.
3. **Recent-trend gate.** The mean of the last 3 filtered days must be
   1.0x–3.0x the mean of the 3 days before them. This rejects launch
   plateaus (flat after the jump) and spike decays (falling tail) while
   keeping steady growers (trend 1.2–2.5).
4. **30-day projection.** The fitted level is compounded at the fitted daily
   growth rate (capped per week regime), with growth decaying to 60% of its
   excess after day 14, then multiplied by a staying-power factor from the
   favorites share and the average session length.
5. **Week regime from platform drift.** The median fitted slope of the
   established games (visits >= 25,000) tells what kind of week this is:
   viral weeks drift up, dead weeks drift down. The projection bar and the
   growth cap adapt:

   | regime | drift | bar | growth cap |
   |--------|-------|-----|------------|
   | dead | < -0.016 | 200,000 | 1.10/day |
   | normal | -0.016 … 0.015 | 100,000 | 1.12/day |
   | viral | >= 0.015 | 60,000 | 1.22/day |

   Only games whose projected total reaches the bar are picked, at most 10,
   best projection first. A week with no game near the bar yields an empty
   list — the correct answer for a week where nothing breaks out.
6. **Accepted noise.** Games that are flat at the snapshot and only start
   rising inside the 30 days after it carry no signal, and day-1 launches
   with a single day of history are not picked.

## Usage

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```

The program scans the input directory for `*.in` files and writes one
`*.out` file per case (`{"ranked": ["g123", ...]}`) to the output directory.

## Dev results (12 public practice snapshots, official kit checker)

| case | score | bar | result |
|------|-------|-----|--------|
| ex1 | 1.0000 | 1.0 | pass |
| p01 | 0.6131 | 0.4 | pass |
| p02 | 0.6131 | 0.4 | pass |
| p03 | 0.7654 | 0.4 | pass |
| p04 | 0.5087 | 0.4 | pass |
| p05 | 0.6367 | 0.4 | pass |
| p06 | 0.2918 | 0.4 | **fail** |
| p07 | 0.6399 | 0.4 | pass |
| p08 | 0.7472 | 0.4 | pass |
| p09 | 0.6340 | 0.4 | pass |
| p10 | 1.0000 | 0.4 | pass (empty list) |
| p11 | 1.0000 | 0.4 | pass (empty list) |
| p12 | 1.0000 | 0.4 | pass (empty list) |

**11 of 12 practice cases pass (92 of 100 dev points).** Mean practice score
0.704. The single failure, p06 (0.29), is a normal week whose breakouts were
mostly new launches and flat-then-late-risers — games with no usable signal
in the snapshot.

For comparison on the same 12 cases: ranking by last-7-day mean averages
0.048 (0/12 pass); a naive flat projection (`visits + 30 * mean7`) averages
0.083 (1/12 pass); the best non-adaptive growth projection averages 0.304
(4/12 pass). The adaptive model is stable across a wide neighbourhood of its
parameters (11/12 pass for most nearby settings).

## Files

- `main.ts` — the whole program (single file, no dependencies)
- `LICENSE` — MIT
- `README.md` — this file
