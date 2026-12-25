#!/usr/bin/env node
// Fast per-series extractor for GRID VALORANT feeds + ability supplements.
// Usage: node extract_series.mjs <dataDir> <series_id> [<series_id> ...]
// Prints one JSON object per series (JSON Lines) to stdout.
// Rollback handling: every GRID undo event carries "revertedEventId"; the original
// event is dropped, as is the undo event itself. Games removed by
// series-!started-game are dropped entirely (also cross-checked against meta/games.csv in Python).
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";

const [, , dataDir, ...seriesIds] = process.argv;

function compactSup(s) {
  const q = s.quality;
  let pos = null, view = null;
  if (q === "gap_exceeded") {
    const c = [s.frame_before, s.frame_after].filter((f) => f && f.position);
    c.sort((a, b) => Math.abs(a.offset_ms || 0) - Math.abs(b.offset_ms || 0));
    if (c.length) { pos = c[0].position; view = c[0].view; }
  }
  if (!pos && s.interpolated && s.interpolated.position) { pos = s.interpolated.position; view = s.interpolated.view; }
  if (!pos) for (const f of [s.frame_before, s.frame_after]) if (f && f.position) { pos = f.position; view = f.view; break; }
  return { q, p: pos ? [pos.x, pos.y] : null, v: view ? [view.x, view.y] : null };
}

function readZst(p) {
  if (!fs.existsSync(p)) return null;
  return zlib.zstdDecompressSync(fs.readFileSync(p)); // Buffer
}
function* linesOf(buf) {
  let i = 0;
  while (i < buf.length) {
    let j = buf.indexOf(0x0a, i);
    if (j === -1) j = buf.length;
    if (j > i) yield buf.toString("utf8", i, j);
    i = j + 1;
  }
}

const ts = (s) => Date.parse(s);

function gameIdOf(e) {
  const a = e.actor || {};
  if (a.type === "game") return a.id;
  const gs = e.seriesState && e.seriesState.games;
  if (gs && gs.length) {
    // prefer a game that carries teams/segments (the active one)
    for (const g of gs) if (g.teams || g.segments || g.map) return g.id;
    return gs[0].id;
  }
  if (e.target && e.target.type === "game") return e.target.id;
  return null;
}

function extract(sid) {
  const feed = readZst(path.join(dataDir, "val", `events_${sid}_grid.jsonl.zst`));
  if (feed == null) return { series_id: sid, error: "missing feed" };
  // Pass 1: collect rollback targets. Only envelopes containing an undo event ("-!") are parsed.
  const reverted = new Set();
  const rolledBackGames = new Set();
  let undoEvents = 0;
  let sessions = 0;
  for (const line of linesOf(feed)) {
    sessions += (line.match(/"type": ?"grid-started-feed"/g) || []).length;
    if (!line.includes("-!")) continue;
    const env = JSON.parse(line);
    for (const e of env.events) {
      if (e.type.includes("-!") || (e.action && e.action.startsWith("!"))) {
        undoEvents++;
        if (e.revertedEventId) reverted.add(e.revertedEventId);
        if (e.type === "series-!started-game" && e.target) rolledBackGames.add(e.target.id);
      }
    }
  }
  function* eventStream() {
    for (const line of linesOf(feed)) {
      const env = JSON.parse(line);
      const t = ts(env.occurredAt);
      for (const e of env.events) yield { t, e };
    }
  }
  // supplement
  const supp = new Map();
  const suppExtra = [];
  const suppText = readZst(path.join(dataDir, "val-ability-supplements", `${sid}.jsonl.zst`));
  if (suppText) {
    for (const line of linesOf(suppText)) {
      if (!line) continue;
      const c = JSON.parse(line);
      if (c.in_grid && c.grid_event_id) supp.set(c.grid_event_id, c);
      else suppExtra.push(c);
    }
  }

  const games = new Map(); // id -> game record
  const getGame = (gid) => {
    let g = games.get(gid);
    if (!g) {
      g = { id: gid, map: null, patch: null, bounds: null, teams: {}, players: {}, rounds: [], cur: null, order: games.size };
      games.set(gid, g);
    }
    return g;
  };
  const stats = { undoEvents, revertedOriginals: 0, rolledBackGames: rolledBackGames.size, sessions, castsNoSupp: 0, castsReverted: 0 };

  function updateFromState(e) {
    const gs = (e.seriesState && e.seriesState.games) || [];
    for (const g of gs) {
      if (!g || !g.id) continue;
      const G = getGame(g.id);
      if (g.map) {
        if (g.map.name) G.map = g.map.name;
        if (g.map.bounds) G.bounds = g.map.bounds;
      }
      if (g.titleVersion && g.titleVersion.name) G.patch = g.titleVersion.name;
      for (const tm of g.teams || []) {
        if (tm.name) G.teams[tm.id] = tm.name;
        for (const p of tm.players || []) {
          const P = G.players[p.id] || (G.players[p.id] = { name: null, team: null, agent: null });
          if (p.name) P.name = p.name;
          P.team = tm.id;
          if (p.character && p.character.name) P.agent = p.character.name;
        }
      }
    }
  }

  function snapshotPlayers(e, gid) {
    const out = [];
    for (const g of (e.seriesState && e.seriesState.games) || []) {
      if (g.id !== gid) continue;
      for (const tm of g.teams || []) {
        for (const p of tm.players || []) {
          out.push({ id: p.id, team: tm.id, side: tm.side, inv: p.inventory ? (p.inventory.items || []).map((i) => i.id) : null, pos: p.position || null, agent: p.character ? p.character.name : null, name: p.name });
        }
      }
    }
    return out;
  }

  let curGid = null;
  for (const { t, e } of eventStream()) {
    const type = e.type;
    if (type === "series-started-game") {
      curGid = e.target.id;
      getGame(curGid);
    }
    if (reverted.has(e.id)) { stats.revertedOriginals++; continue; }
    if (type.includes("-!")) continue;
    updateFromState(e);
    let gid = curGid || gameIdOf(e);
    if (type === "game-started-round") { gid = e.actor.id; curGid = gid; }
    if (!gid || rolledBackGames.has(gid)) continue;
    const G = games.get(gid);
    if (!G) continue;

    if (type === "game-started-round") {
      const seq = e.target && e.target.id && e.target.id.startsWith("round-") ? parseInt(e.target.id.slice(6), 10) : G.rounds.length + 1;
      const R = { n: seq, start: t, live: null, end: null, winner: null, sides: {}, freeze: {}, casts: [], kills: [], plant: null, pos: [], opPickups: [] };
      G.rounds.push(R);
      G.cur = R;
      continue;
    }
    const R = G.cur;
    if (!R) continue;
    switch (type) {
      case "round-ended-freezetime": {
        R.live = t;
        for (const p of snapshotPlayers(e, gid)) {
          R.sides[p.team] = p.side;
          R.freeze[p.id] = { team: p.team, side: p.side, op: !!(p.inv && p.inv.includes("operator")), pos: p.pos, agent: p.agent };
        }
        break;
      }
      case "team-won-round": {
        R.winner = e.actor.id;
        if (R.end == null) R.end = t;
        break;
      }
      case "game-ended-round": {
        if (R.end == null) R.end = t;
        R.closed = t;
        break;
      }
      case "player-used-ability": {
        const s = supp.get(e.id);
        const a = e.actor || {};
        const st = a.state || {};
        R.casts.push({ id: e.id, t, p: a.id, ab: e.target ? e.target.id : null, side: st.side || null, team: st.teamId || null, s: s ? 1 : 0,
          sup: s || null, gpos: st.game && st.game.position ? st.game.position : null });
        if (!s) stats.castsNoSupp++;
        break;
      }
      case "player-killed-player":
      case "player-teamkilled-player": {
        const ad = e.actor && e.actor.stateDelta ? e.actor.stateDelta : {};
        const w = (ad.round && ad.round.weaponKills) || (ad.game && ad.game.weaponKills) || (ad.series && ad.series.weaponKills) || null;
        R.kills.push({ t, k: e.actor.id, v: e.target.id, kt: (e.actor.state || {}).teamId, vt: (e.target.state || {}).teamId, w: w ? Object.keys(w) : [] });
        break;
      }
      case "player-selfkilled-player": {
        R.kills.push({ t, k: null, v: e.actor.id, kt: null, vt: (e.actor.state || {}).teamId, w: [] });
        break;
      }
      case "player-revived-player":
      case "player-selfrevived-player": {
        const who = type === "player-selfrevived-player" ? e.actor.id : e.target.id;
        R.kills.push({ t, revive: who });
        break;
      }
      case "player-completed-plantBomb": {
        R.plant = { t, p: e.actor.id, team: (e.actor.state || {}).teamId };
        break;
      }
      case "player-pickedUp-item":
      case "player-dropped-item": {
        if (e.target && e.target.id === "operator") R.opPickups.push({ t, p: e.actor.id, up: type === "player-pickedUp-item" });
        break;
      }
      default:
        break;
    }
    // positions for operator tracking (live phase only)
    if (R.live != null && R.end == null || (R.live != null && type === "team-won-round")) {
      const snap = snapshotPlayers(e, gid);
      if (snap.length) {
        const ps = [];
        if (t - R.live <= 40500) {
          R.posLast = R.posLast || {};
          for (const p of snap) {
            if (!p.pos) continue;
            const last = R.posLast[p.id];
            if (last !== undefined && t - last < 1900) continue;
            R.posLast[p.id] = t;
            ps.push([p.id, Math.round(p.pos.x), Math.round(p.pos.y)]);
          }
        }
        if (ps.length) R.pos.push([t, ps]);
      }
    }
  }

  // supplement casts not in GRID (buy phase / between rounds): attach by time
  const extra = [];
  for (const c of suppExtra) {
    if (rolledBackGames.has(c.game_id)) continue;
    const cs = compactSup(c);
    extra.push({ t: ts(c.occurred_at), game_id: c.game_id, player_id: c.player_id, ability: c.ability, q: cs.q, p: cs.p, v: cs.v });
  }

  const out = { series_id: sid, stats, games: [] };
  for (const G of games.values()) {
    out.games.push({
      id: G.id, map: G.map, patch: G.patch, bounds: G.bounds, teams: G.teams,
      players: G.players,
      rounds: G.rounds.map((R) => ({ n: R.n, start: R.start, live: R.live, end: R.end, winner: R.winner, sides: R.sides, freeze: R.freeze,
        casts: R.casts.map((c) => ({ t: c.t, p: c.p, ab: c.ab, side: c.side, team: c.team, sup: c.sup ? compactSup(c.sup) : null, gpos: c.gpos })),
        kills: R.kills, plant: R.plant, pos: R.pos, opPickups: R.opPickups })),
      extra: extra.filter((x) => x.game_id === G.id),
    });
  }
  return out;
}

for (const sid of seriesIds) {
  try {
    process.stdout.write(JSON.stringify(extract(sid)) + "\n");
  } catch (err) {
    process.stdout.write(JSON.stringify({ series_id: sid, error: String(err && err.stack || err) }) + "\n");
  }
}
