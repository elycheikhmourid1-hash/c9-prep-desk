# Methodology — C9 Prep Desk

## Problem

Before a match, a Cloud9 VALORANT or Game Changers coach needs to know, in seconds, where an opponent's
utility is placed, who holds the Operator and where they set up early in the round, and what to do about
it — and whether Cloud9 itself is predictable. C9 Prep Desk turns official GRID event feeds into that brief.

## Data model

Inputs (local GRID starter repo, outside this project):

- `val/events_<series>_grid.jsonl.zst` — GRID series event feeds (JSON Lines).
- `val-ability-supplements/<series>.jsonl.zst` — caster position, aim (`view`) and quality flags per ability
  cast, joined on `grid_event_id == events[].id`.
- `val/series.csv`, `meta/games.csv`, `meta/teams.csv` — series index, played games, canonical team names.

Default scope: every VCT Americas series plus every Game Changers NA series (295 series), which includes
Cloud9 (VCT Americas), Cloud9 GC and all of their opponents. Teams are keyed by GRID team **ID**, because
broadcast names change and two teams can share a name.

Processing steps:

1. **Series selection** from `val/series.csv` (instant), then **parallel extraction**: a
   `ProcessPoolExecutor` splits the selected series across CPU cores. Each worker runs the extractor
   (`extract_series.mjs`, Node.js, fast JSON parsing and streaming zstd decompression; a pure-Python
   fallback with identical output exists via `--engine python`).
2. **Round reconstruction.** `game-started-round` opens a round (buy phase); `round-ended-freezetime` is the
   barrier drop (t = 0 of the live round); `team-won-round` closes it. Team sides come from the full state at
   the barrier drop. Only games listed in `meta/games.csv` are kept.
3. **Aggregation** in Python into compact columnar fact tables: team-rounds, ability casts and Operator
   position samples. The web app filters and aggregates these client-side, so every filter combination is
   computed from the same evidence.

## Rollback handling

GRID marks undone events with `!` before the action (`player-!used-ability`, `game-!started-round`,
`round-!ended-freezetime`, `team-!won-round`, `series-!started-game`, …). Every undo event carries
`revertedEventId`, pointing at the original event.

- Pass 1 collects all `revertedEventId`s and the game IDs removed by `series-!started-game`
  (abandoned / restarted maps).
- Pass 2 skips every reverted original event and every undo event itself.
- Games removed by `series-!started-game` are dropped, and any game absent from `meta/games.csv` is dropped.
- Supplement casts are attached to GRID `player-used-ability` events, so reverted casts disappear with them.

In the default scope this removed 1,783 reverted originals (1,793 undo events) and 9 rolled-back maps.

## Cast position vs landing point (transparency)

The ability supplement gives the **caster's position and aim at the moment of the cast**. No feed records
where the ability landed. Therefore every marker, heatmap and insight in C9 Prep Desk is labeled
**cast position**, never landing point. We do not project aim rays or fit throw models.

- Position choice follows the supplement README: `interpolated` for `ok`, `missing_after` and
  `missing_before`; for `gap_exceeded`, whichever of `frame_before` / `frame_after` is closer to the cast.
  If no supplement row exists, GRID's own (less precise) 2D position is used.
- Supplement casts with `in_grid: false` (mostly buy-phase placements) are attached to the round whose time
  span contains them, and flagged as buy phase.
- Ability groups: **sentinel / placeable** (trapwire, cyber-cage, spycam, alarmbot, turret, nanoswarm,
  razorvine, shear, arc-rose, trademark, rendezvous, gravnet, sonic-sensor, barrier-mesh, barrier-orb,
  slow-orb), **recon**, **smokes**.
- Coordinates are normalized to each map's GRID `map.bounds` into [0, 1]², with y flipped so +y (north) is up.
  Aim vectors are transformed the same way. No Riot map art is used; the map is a neutral grid.

## Operator profiler and 0–20s / 20–40s windows

- **Possession / buy:** a team-round counts as an Operator round if a player of that team has `operator`
  in inventory at `round-ended-freezetime`. The **primary holder** is the player with the most such rounds;
  the agent is the agent that player used.
- **Elapsed time** is wall-clock seconds since the barrier drop (`round-ended-freezetime`).
- **Windows:** 0–20s = [0, 20) s, 20–40s = [20, 40) s. Samples after 40 s are ignored.
- Holder tracking through the round follows Operator pickups/drops; samples while the holder is dead are
  excluded (deaths and revives are tracked). Positions come from player positions in event states and are
  downsampled to at most one sample per player per ~2 s. Samples far outside the map bounds are dropped.
- Setup zones use a 6×6 grid over the normalized map; the zone statistic counts **distinct rounds** with the
  holder in that zone, so one long stay does not dominate.
- Evidence example: `6 of 10 Operator rounds (0–20s) (60%)`.

## Anti-strat scoring

Candidate tendencies are generated for the current filter:

1. Sentinel utility concentration: top zone share of rounds with sentinel casts.
2. Smoke and recon origin concentration (live-phase casts).
3. Operator buy rate, primary holder, and top setup zones in 0–20s and 20–40s.
4. Opening-duel (first blood) rate.
5. Round win rate baseline.

`score = share × min(1, rounds / 12)`. The share measures how concentrated / strong the tendency is; the
reliability factor prevents tiny samples from ranking first. Tendencies are sorted by score and each is
paired with a template coach counter-response. In Cloud9 / Cloud9 GC self-scout mode the same tendencies are
phrased as predictability warnings with suggested variation.

Every insight carries evidence pills with rounds analyzed, event count and percentage.

## Limitations

- Cast positions are not landing points.
- Zone names (e.g. "bottom-center (cell D6)") refer to the normalized GRID coordinate grid, which may be
  rotated relative to the in-game minimap orientation.
- VCT Americas 2025 movement samples are 1 Hz, so cast positions there are less precise (supplement
  `gap_exceeded` handling applies).
- Wall-clock elapsed time can include rare in-round pauses.
- Counter-responses are rule-based templates, not a model of the opponent's full strategy.
