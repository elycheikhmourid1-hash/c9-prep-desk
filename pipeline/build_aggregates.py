#!/usr/bin/env python3
"""C9 Prep Desk — aggregate builder.

Reads official GRID VALORANT series feeds + ability supplements from the local
GRID starter repo (kept OUTSIDE this project), extracts compact per-round facts
with a parallel worker pool, and writes lightweight JSON for the static web app:

  web/public/data/index.json          catalog: teams, maps, patches, tournaments, counts
  web/public/data/briefs.json         columnar fact tables (rounds, ability casts, operator samples)
  web/public/data/teams/<teamId>.json per-team slices (loaded on demand by the UI)

Default scope: every VCT Americas series + every Game Changers NA series
(covers Cloud9, Cloud9 GC and all of their opponents).

Usage:
  python pipeline/build_aggregates.py [--data-dir DIR] [--scope default|americas|gc-na|all|cloud9]
                                      [--teams "Cloud9,Sentinels"] [--max-series N] [--workers N]
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import os
import shutil
import subprocess
import sys
import time
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
DEFAULT_DATA = PROJECT.parent / "grid-data" / "stl-hackathon-2026-grid-starter"
OUT_DIR = PROJECT / "web" / "public" / "data"

CLOUD9_IDS = {"79": "Cloud9", "3429": "Cloud9 GC"}

SENTINEL_AGENTS = {"cypher", "killjoy", "vyse", "chamber", "deadlock", "sage"}
ABILITY_CATEGORY = {
    "trapwire": "sentinel", "cyber-cage": "sentinel", "spycam": "sentinel",
    "alarmbot": "sentinel", "turret": "sentinel", "nanoswarm": "sentinel",
    "razorvine": "sentinel", "shear": "sentinel", "arc-rose": "sentinel",
    "trademark": "sentinel", "rendezvous": "sentinel",
    "gravnet": "sentinel", "sonic-sensor": "sentinel", "barrier-mesh": "sentinel",
    "barrier-orb": "sentinel", "slow-orb": "sentinel",
    "recon-bolt": "recon", "owl-drone": "recon", "haunt": "recon", "prowler": "recon",
    "trailblazer": "recon", "seekers": "recon", "stealth-drone": "recon",
    "wingman": "recon", "zero-point": "recon", "gravity-well": "recon",
    "dark-cover": "smoke", "sky-smoke": "smoke", "poison-cloud": "smoke", "toxic-screen": "smoke",
    "cloudburst": "smoke", "cove": "smoke", "ruse": "smoke", "cascade": "smoke",
    "nebula-dissipate": "smoke", "dark-veil": "smoke",
}
CATEGORIES = ["sentinel", "recon", "smoke"]


def bucket_window(elapsed):
    """Seconds since the barrier dropped -> Operator setup window: 0 for [0,20), 1 for [20,40), else None."""
    if elapsed is None or elapsed < 0:
        return None
    if elapsed < 20:
        return 0
    if elapsed < 40:
        return 1
    return None


def evidence(count, total, unit="rounds"):
    """Evidence pill payload: event count, denominator and percentage."""
    pct = round(100.0 * count / total, 1) if total else 0.0
    return {"count": int(count), "total": int(total), "pct": pct, "unit": unit,
            "label": f"{int(count)} of {int(total)} {unit} ({pct:g}%)"}


def collect_rollbacks(events):
    """Return (reverted_ids, rolled_back_game_ids) from flat GRID events."""
    reverted, games = set(), set()
    for e in events:
        typ = e.get("type", "")
        if "-!" in typ:
            rid = e.get("revertedEventId")
            if rid:
                reverted.add(rid)
            if typ == "series-!started-game":
                gid = (e.get("target") or {}).get("id")
                if gid:
                    games.add(gid)
    return reverted, games


def is_undo(event):
    return "-!" in event.get("type", "")


def normalize_point(x, y, bounds):
    """Game units -> [0,1]^2 within map bounds; y flipped so north is up on screen."""
    mnx, mny = bounds["min"]["x"], bounds["min"]["y"]
    mxx, mxy = bounds["max"]["x"], bounds["max"]["y"]
    nx = (x - mnx) / (mxx - mnx) if mxx != mnx else 0.5
    ny = 1.0 - (y - mny) / (mxy - mny) if mxy != mny else 0.5
    return round(nx, 4), round(ny, 4)


def normalize_view(vx, vy, bounds):
    """Aim unit vector -> screen space (y flipped), renormalized."""
    w = (bounds["max"]["x"] - bounds["min"]["x"]) or 1.0
    h = (bounds["max"]["y"] - bounds["min"]["y"]) or 1.0
    ax, ay = vx / w, -vy / h
    n = math.hypot(ax, ay)
    if n == 0:
        return 0.0, 0.0
    return round(ax / n, 3), round(ay / n, 3)


def pick_cast_frame(sup):
    """Choose supplement position/aim following the supplement README quality rules."""
    if not sup:
        return None, None, "no_supplement"
    if "p" in sup:  # compact form emitted by extract_series.mjs
        pos = {"x": sup["p"][0], "y": sup["p"][1]} if sup.get("p") else None
        view = {"x": sup["v"][0], "y": sup["v"][1]} if sup.get("v") else None
        return pos, view, sup.get("q")
    q = sup.get("q")
    interp, before, after = sup.get("i"), sup.get("b"), sup.get("a")
    if q == "gap_exceeded":
        cands = [f for f in (before, after) if f and f.get("position")]
        if cands:
            f = min(cands, key=lambda f: abs(f.get("offset_ms") or 0))
            return f.get("position"), f.get("view"), q
    if interp and interp.get("position"):
        return interp["position"], interp.get("view"), q
    for f in (before, after):
        if f and f.get("position"):
            return f["position"], f.get("view"), q
    return None, None, q or "missing_both"


def read_series_index(data_dir):
    with open(data_dir / "val" / "series.csv", newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def select_series(rows, scope, teams, max_series):
    def names(r):
        return [t.strip() for t in r["teams"].split(" vs ")]

    c9 = lambda r: any(n.startswith("Cloud9") for n in names(r))
    if scope == "all":
        sel = list(rows)
    elif scope == "americas":
        sel = [r for r in rows if r["event"].startswith("VCT Americas") or c9(r)]
    elif scope == "gc-na":
        sel = [r for r in rows if r["event"].startswith("Game Changers NA")]
    elif scope == "cloud9":
        sel = [r for r in rows if c9(r)]
    else:
        sel = [r for r in rows if r["event"].startswith(("VCT Americas", "Game Changers NA")) or c9(r)]
    if teams:
        wanted = [t.lower() for t in teams]
        sel = [r for r in sel if any(any(w in n.lower() for w in wanted) for n in names(r))]
    if max_series:
        sel = sel[:max_series]
    return sel


def read_games_meta(data_dir):
    games = {}
    with open(data_dir / "meta" / "games.csv", newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if r["title"] == "val":
                games.setdefault(r["series_id"], {})[r["game_id"]] = r
    return games


def read_team_names(data_dir):
    names = {}
    with open(data_dir / "meta" / "teams.csv", newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            if r["title"] == "val":
                names[r["team_id"]] = r["name"]
    return names


def run_node_batch(args):
    data_dir, sids = args
    proc = subprocess.run([shutil.which("node"), str(HERE / "extract_series.mjs"), str(data_dir), *sids],
                          capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr[-2000:])
    return [json.loads(l) for l in proc.stdout.splitlines() if l.strip()]


def extract_python(data_dir, sid):
    """Pure-Python fallback extractor (same contract as extract_series.mjs, slower)."""
    import zstandard

    def read(p):
        if not p.exists():
            return None
        with zstandard.open(p, "rt", encoding="utf-8") as f:
            return f.read()

    feed = read(data_dir / "val" / f"events_{sid}_grid.jsonl.zst")
    if feed is None:
        return {"series_id": sid, "error": "missing feed"}
    events = []
    sessions = 0
    for line in feed.splitlines():
        if not line:
            continue
        env = json.loads(line)
        t = int(datetime.fromisoformat(env["occurredAt"].replace("Z", "+00:00")).timestamp() * 1000)
        for e in env["events"]:
            if e["type"] == "grid-started-feed":
                sessions += 1
            events.append((t, e))
    reverted, rolled = collect_rollbacks([e for _, e in events])
    undo = sum(1 for _, e in events if is_undo(e))
    supp, extra = {}, []
    st = read(data_dir / "val-ability-supplements" / f"{sid}.jsonl.zst")
    if st:
        for line in st.splitlines():
            if not line:
                continue
            c = json.loads(line)
            if c.get("in_grid") and c.get("grid_event_id"):
                supp[c["grid_event_id"]] = c
            else:
                extra.append(c)

    def gid_of(e):
        a = e.get("actor") or {}
        if a.get("type") == "game":
            return a.get("id")
        gs = (e.get("seriesState") or {}).get("games") or []
        if gs:
            for g in gs:
                if g.get("teams") or g.get("segments") or g.get("map"):
                    return g.get("id")
            return gs[0].get("id")
        tg = e.get("target") or {}
        if tg.get("type") == "game":
            return tg.get("id")
        return None

    games = {}

    def G(gid):
        if gid not in games:
            games[gid] = {"id": gid, "map": None, "patch": None, "bounds": None, "teams": {}, "players": {}, "rounds": [], "cur": None}
        return games[gid]

    def update(e):
        for g in (e.get("seriesState") or {}).get("games") or []:
            if not g or not g.get("id"):
                continue
            gg = G(g["id"])
            m = g.get("map")
            if m:
                gg["map"] = m.get("name") or gg["map"]
                gg["bounds"] = m.get("bounds") or gg["bounds"]
            tv = g.get("titleVersion")
            if tv and tv.get("name"):
                gg["patch"] = tv["name"]
            for tm in g.get("teams") or []:
                if tm.get("name"):
                    gg["teams"][tm["id"]] = tm["name"]
                for p in tm.get("players") or []:
                    P = gg["players"].setdefault(p["id"], {"name": None, "team": None, "agent": None})
                    P["name"] = p.get("name") or P["name"]
                    P["team"] = tm["id"]
                    if p.get("character"):
                        P["agent"] = p["character"].get("name") or P["agent"]

    def snap(e, gid):
        out = []
        for g in (e.get("seriesState") or {}).get("games") or []:
            if g.get("id") != gid:
                continue
            for tm in g.get("teams") or []:
                for p in tm.get("players") or []:
                    inv = [i["id"] for i in (p.get("inventory") or {}).get("items", [])] if p.get("inventory") is not None else None
                    out.append({"id": p["id"], "team": tm["id"], "side": tm.get("side"), "inv": inv, "pos": p.get("position"),
                                "agent": (p.get("character") or {}).get("name"), "name": p.get("name")})
        return out

    stats = {"undoEvents": undo, "revertedOriginals": 0, "rolledBackGames": len(rolled), "sessions": sessions, "castsNoSupp": 0}
    cur = None
    for t, e in events:
        typ = e["type"]
        if typ == "series-started-game":
            cur = e["target"]["id"]
            G(cur)
        if e["id"] in reverted:
            stats["revertedOriginals"] += 1
            continue
        if is_undo(e):
            continue
        update(e)
        gid = cur or gid_of(e)
        if typ == "game-started-round":
            gid = cur = e["actor"]["id"]
        if not gid or gid in rolled or gid not in games:
            continue
        gg = games[gid]
        if typ == "game-started-round":
            tid = (e.get("target") or {}).get("id") or ""
            n = int(tid[6:]) if tid.startswith("round-") else len(gg["rounds"]) + 1
            gg["cur"] = {"n": n, "start": t, "live": None, "end": None, "winner": None, "sides": {}, "freeze": {},
                         "casts": [], "kills": [], "plant": None, "pos": [], "opPickups": []}
            gg["rounds"].append(gg["cur"])
            continue
        R = gg["cur"]
        if R is None:
            continue
        if typ == "round-ended-freezetime":
            R["live"] = t
            for p in snap(e, gid):
                R["sides"][p["team"]] = p["side"]
                R["freeze"][p["id"]] = {"team": p["team"], "side": p["side"], "op": bool(p["inv"] and "operator" in p["inv"]),
                                        "pos": p["pos"], "agent": p["agent"]}
        elif typ == "team-won-round":
            R["winner"] = e["actor"]["id"]
            if R["end"] is None:
                R["end"] = t
        elif typ == "game-ended-round":
            if R["end"] is None:
                R["end"] = t
        elif typ == "player-used-ability":
            s = supp.get(e["id"])
            a = e.get("actor") or {}
            stt = a.get("state") or {}
            R["casts"].append({"t": t, "p": a.get("id"), "ab": (e.get("target") or {}).get("id"), "side": stt.get("side"),
                               "team": stt.get("teamId"),
                               "sup": {"q": s.get("quality"), "i": s.get("interpolated"), "b": s.get("frame_before"), "a": s.get("frame_after")} if s else None,
                               "gpos": (stt.get("game") or {}).get("position")})
            if not s:
                stats["castsNoSupp"] += 1
        elif typ in ("player-killed-player", "player-teamkilled-player"):
            ad = (e.get("actor") or {}).get("stateDelta") or {}
            w = (ad.get("round") or {}).get("weaponKills") or (ad.get("game") or {}).get("weaponKills") or (ad.get("series") or {}).get("weaponKills") or {}
            R["kills"].append({"t": t, "k": e["actor"]["id"], "v": e["target"]["id"], "kt": (e["actor"].get("state") or {}).get("teamId"),
                               "vt": (e["target"].get("state") or {}).get("teamId"), "w": list(w.keys())})
        elif typ == "player-selfkilled-player":
            R["kills"].append({"t": t, "k": None, "v": e["actor"]["id"], "kt": None, "vt": (e["actor"].get("state") or {}).get("teamId"), "w": []})
        elif typ in ("player-revived-player", "player-selfrevived-player"):
            who = e["actor"]["id"] if typ == "player-selfrevived-player" else e["target"]["id"]
            R["kills"].append({"t": t, "revive": who})
        elif typ == "player-completed-plantBomb":
            R["plant"] = {"t": t, "p": e["actor"]["id"], "team": (e["actor"].get("state") or {}).get("teamId")}
        elif typ in ("player-pickedUp-item", "player-dropped-item"):
            if (e.get("target") or {}).get("id") == "operator":
                R["opPickups"].append({"t": t, "p": e["actor"]["id"], "up": typ == "player-pickedUp-item"})
        if R["live"] is not None and (R["end"] is None or typ == "team-won-round"):
            ps = [[p["id"], round(p["pos"]["x"]), round(p["pos"]["y"])] for p in snap(e, gid) if p["pos"]]
            if ps:
                R["pos"].append([t, ps])
    ex = []
    for c in extra:
        if c.get("game_id") in rolled:
            continue
        ex.append({"t": int(datetime.fromisoformat(c["occurred_at"].replace("Z", "+00:00")).timestamp() * 1000), "game_id": c["game_id"],
                   "player_id": c["player_id"], "ability": c.get("ability"), "q": c.get("quality"), "i": c.get("interpolated"),
                   "b": c.get("frame_before"), "a": c.get("frame_after")})
    out = {"series_id": sid, "stats": stats, "games": []}
    for gg in games.values():
        out["games"].append({"id": gg["id"], "map": gg["map"], "patch": gg["patch"], "bounds": gg["bounds"], "teams": gg["teams"],
                             "players": gg["players"], "rounds": gg["rounds"],
                             "extra": [x for x in ex if x["game_id"] == gg["id"]]})
    return out


def python_batch(args):
    data_dir, sids = args
    return [extract_python(Path(data_dir), s) for s in sids]


class Dict1:
    def __init__(self):
        self.items = []
        self.idx = {}

    def __call__(self, v):
        if v not in self.idx:
            self.idx[v] = len(self.items)
            self.items.append(v)
        return self.idx[v]


def build_facts(series_results, series_meta, games_meta, team_names):
    teams, players, agents, abilities, maps, patches, tourns, game_ids = (Dict1() for _ in range(8))
    player_names = {}
    rounds_out, casts_out, ops_out = [], [], []
    map_bounds = {}
    stats = Counter()
    games_seen = set()
    team_circuit = defaultdict(Counter)

    for res in series_results:
        sid = res["series_id"]
        if res.get("error"):
            stats["series_errors"] += 1
            print("series error", sid, res["error"][:300], file=sys.stderr)
            continue
        tourn = series_meta[sid]["event"]
        stats["series"] += 1
        for k, v in res["stats"].items():
            stats[k] += v
        valid_games = games_meta.get(sid, {})
        circuit = "VCT Americas" if tourn.startswith("VCT Americas") else ("Masters" if tourn.startswith("VALORANT Masters") else "Game Changers")
        for g in res["games"]:
            gid = g["id"]
            if gid not in valid_games:
                stats["games_dropped_not_in_meta"] += 1
                continue
            if not g["rounds"] or not g["bounds"] or not g["map"]:
                stats["games_dropped_empty"] += 1
                continue
            games_seen.add(gid)
            bounds = g["bounds"]
            map_name = g["map"]
            map_bounds.setdefault(map_name, bounds)
            patch = g["patch"] or valid_games[gid].get("patch") or "?"
            gidx = game_ids(gid)
            m_i, p_i, t_i = maps(map_name), patches(patch), tourns(tourn)
            plist = g["players"]
            for pid_, pinfo in plist.items():
                if pinfo.get("name"):
                    player_names[pid_] = pinfo["name"]

            extra_by_round = defaultdict(list)
            rs = g["rounds"]
            for x in g.get("extra", []):
                if ABILITY_CATEGORY.get(x.get("ability")) is None:
                    continue
                for i, R in enumerate(rs):
                    nxt = rs[i + 1]["start"] if i + 1 < len(rs) else None
                    if x["t"] >= R["start"] - 5000 and (nxt is None or x["t"] < nxt):
                        extra_by_round[i].append(x)
                        break

            for ri, R in enumerate(rs):
                if R["live"] is None or not R["sides"]:
                    stats["rounds_without_live_phase"] += 1
                    continue
                stats["rounds"] += 1
                rn = R["n"]
                sides = R["sides"]
                op_holders_freeze = defaultdict(list)
                for pid, f in R["freeze"].items():
                    if f.get("op"):
                        op_holders_freeze[f["team"]].append(pid)
                fb_team = None
                for k in R["kills"]:
                    if "revive" in k or k["t"] < R["live"]:
                        continue
                    if k.get("kt") and k.get("kt") != k.get("vt"):
                        fb_team = k["kt"]
                    break
                plant_team = R["plant"]["team"] if R.get("plant") else None
                pistol = 1 if rn in (1, 13) else 0
                for tid in sides:
                    opp = [o for o in sides if o != tid]
                    opp = opp[0] if opp else None
                    holders = op_holders_freeze.get(tid, [])
                    hp = players(holders[0]) if holders else -1
                    ha = -1
                    if holders:
                        ag = (plist.get(holders[0]) or {}).get("agent") or (R["freeze"].get(holders[0]) or {}).get("agent")
                        ha = agents(ag) if ag else -1
                    rounds_out.append([
                        teams(tid), teams(opp) if opp else -1, gidx, rn, m_i,
                        0 if sides[tid] == "defender" else 1, p_i, t_i,
                        1 if R["winner"] == tid else 0,
                        1 if holders else 0, hp, ha,
                        1 if fb_team == tid else 0,
                        1 if plant_team == tid else 0,
                        pistol,
                    ])
                    team_circuit[tid][circuit] += 1
                    if holders:
                        stats["team_rounds_with_operator"] += 1

                def add_cast(pid, ab, t, sup, gpos, team_hint=None, source=0):
                    cat = ABILITY_CATEGORY.get(ab)
                    if not cat:
                        return
                    P = plist.get(pid) or {}
                    tid = team_hint or P.get("team") or (R["freeze"].get(pid) or {}).get("team")
                    if not tid or tid not in sides:
                        stats["casts_unknown_team"] += 1
                        return
                    side = sides.get(tid)
                    pos, view, q = pick_cast_frame(sup)
                    if pos is None and gpos:
                        pos, q = gpos, "grid_position"
                    if pos is None:
                        stats["casts_without_position"] += 1
                        return
                    nx, ny = normalize_point(pos["x"], pos["y"], bounds)
                    ax, ay = normalize_view(view["x"], view["y"], bounds) if view else (0.0, 0.0)
                    phase = 0 if t < R["live"] else 1
                    el = round((t - R["live"]) / 1000.0, 1)
                    ag = P.get("agent") or (R["freeze"].get(pid) or {}).get("agent") or "?"
                    casts_out.append([
                        teams(tid), gidx, rn, m_i, 0 if side == "defender" else 1, p_i, t_i,
                        players(pid), agents(ag), abilities(ab), CATEGORIES.index(cat),
                        nx, ny, ax, ay, phase, el, source,
                    ])
                    stats["casts_" + cat] += 1
                    if q == "gap_exceeded":
                        stats["casts_gap_exceeded"] += 1

                for c in R["casts"]:
                    add_cast(c["p"], c["ab"], c["t"], c.get("sup"), c.get("gpos"), c.get("team"), 0)
                for x in extra_by_round.get(ri, []):
                    add_cast(x["player_id"], x.get("ability"), x["t"], ({"q": x.get("q"), "p": x.get("p"), "v": x.get("v")} if "p" in x else {"q": x.get("q", x.get("quality")), "i": x.get("i", x.get("interpolated")), "b": x.get("b", x.get("frame_before")), "a": x.get("a", x.get("frame_after"))}),
                             None, None, 1)
                    stats["casts_not_in_grid_feed"] += 1

                holders = {}
                for pid, f in R["freeze"].items():
                    if f.get("op"):
                        holders[pid] = f["team"]
                timeline = []
                for t, ps in R["pos"]:
                    timeline.append((t, 0, ps))
                for pk in R["opPickups"]:
                    timeline.append((pk["t"], 1 if pk["up"] else -1, pk))
                for k in R["kills"]:
                    timeline.append((k["t"], 2, k))
                timeline.sort(key=lambda z: (z[0], z[1]))
                dead = set()
                last_sample = {}
                for t, kind, payload in timeline:
                    if kind == 2:
                        if "revive" in payload:
                            dead.discard(payload["revive"])
                        else:
                            dead.add(payload["v"])
                        continue
                    if kind in (1, -1):
                        pid = payload["p"]
                        if kind == 1:
                            team = (plist.get(pid) or {}).get("team")
                            if team:
                                holders[pid] = team
                        else:
                            holders.pop(pid, None)
                        continue
                    if not holders:
                        continue
                    el = (t - R["live"]) / 1000.0
                    win = bucket_window(el)
                    if win is None:
                        continue
                    for pid, x, y in payload:
                        if pid not in holders or pid in dead:
                            continue
                        key = (pid, win)
                        if key in last_sample and t - last_sample[key] < 2000:
                            continue
                        last_sample[key] = t
                        tid = holders[pid]
                        if tid not in sides:
                            continue
                        nx, ny = normalize_point(x, y, bounds)
                        if not (-0.05 <= nx <= 1.05 and -0.05 <= ny <= 1.05):
                            stats["operator_samples_out_of_bounds"] += 1
                            continue
                        ag = (plist.get(pid) or {}).get("agent") or "?"
                        ops_out.append([teams(tid), gidx, rn, m_i, 0 if sides[tid] == "defender" else 1, p_i, t_i,
                                        players(pid), agents(ag), win, nx, ny, round(el, 1)])
                        stats["operator_samples"] += 1

    return {
        "dicts": {"teams": teams.items, "players": players.items, "agents": agents.items, "abilities": abilities.items,
                  "maps": maps.items, "patches": patches.items, "tournaments": tourns.items, "games": game_ids.items},
        "rounds": rounds_out, "casts": casts_out, "operator": ops_out,
        "mapBounds": map_bounds, "stats": stats, "games": games_seen, "teamCircuit": team_circuit,
        "playerNames": player_names,
    }


ROUND_COLS = ["team", "opponent", "game", "round", "map", "side", "patch", "tournament", "won", "opBought", "opHolder", "opAgent", "firstBlood", "planted", "pistol"]
CAST_COLS = ["team", "game", "round", "map", "side", "patch", "tournament", "player", "agent", "ability", "category", "x", "y", "aimX", "aimY", "phase", "elapsed", "source"]
OP_COLS = ["team", "game", "round", "map", "side", "patch", "tournament", "player", "agent", "window", "x", "y", "elapsed"]


def validate_schema(index, briefs):
    """Return a list of schema problems (empty == valid)."""
    errs = []
    for k in ("schemaVersion", "generatedAt", "counts", "teams", "maps", "patches", "tournaments", "columns", "notes"):
        if k not in index:
            errs.append(f"index missing {k}")
    for c in ("series", "games", "rounds", "teams", "maps"):
        if c not in index.get("counts", {}):
            errs.append(f"index.counts missing {c}")
    for k in ("dicts", "rounds", "casts", "operator", "columns", "categories", "mapBounds"):
        if k not in briefs:
            errs.append(f"briefs missing {k}")
    cols = briefs.get("columns", {})
    for name, expect in (("rounds", ROUND_COLS), ("casts", CAST_COLS), ("operator", OP_COLS)):
        if cols.get(name) != expect:
            errs.append(f"columns.{name} mismatch")
        for i, row in enumerate(briefs.get(name, [])):
            if len(row) != len(expect):
                errs.append(f"{name}[{i}] has {len(row)} fields, expected {len(expect)}")
                break
    nteams = len(briefs.get("dicts", {}).get("teams", []))
    for i, row in enumerate(briefs.get("rounds", [])):
        if not (0 <= row[0] < nteams):
            errs.append(f"rounds[{i}] bad team index")
            break
        if row[5] not in (0, 1):
            errs.append(f"rounds[{i}] bad side")
            break
    for i, row in enumerate(briefs.get("casts", [])):
        if not (-0.3 <= row[11] <= 1.3 and -0.3 <= row[12] <= 1.3):
            errs.append(f"casts[{i}] coords out of range")
            break
    for i, row in enumerate(briefs.get("operator", [])):
        if row[9] not in (0, 1):
            errs.append(f"operator[{i}] bad window")
            break
    return errs


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data-dir", default=os.environ.get("STL_DATA_DIR", str(DEFAULT_DATA)))
    ap.add_argument("--scope", default="default", choices=["default", "americas", "gc-na", "all", "cloud9"])
    ap.add_argument("--teams", default=None, help="comma-separated team name filters (series where any listed team plays)")
    ap.add_argument("--max-series", type=int, default=None)
    ap.add_argument("--workers", type=int, default=os.cpu_count() or 4)
    ap.add_argument("--engine", default="auto", choices=["auto", "node", "python"])
    ap.add_argument("--out", default=str(OUT_DIR))
    a = ap.parse_args(argv)

    data_dir = Path(a.data_dir).resolve()
    if not (data_dir / "val").is_dir():
        sys.exit(f"GRID data not found at {data_dir}")
    if PROJECT in data_dir.parents or data_dir == PROJECT:
        sys.exit("Refusing to read GRID data from inside the project directory; keep raw data outside the repo.")
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)

    t0 = time.time()
    rows = read_series_index(data_dir)
    teams = [t.strip() for t in a.teams.split(",")] if a.teams else None
    sel = select_series(rows, a.scope, teams, a.max_series)
    series_meta = {r["series_id"]: r for r in rows}
    games_meta = read_games_meta(data_dir)
    team_names = read_team_names(data_dir)
    engine = a.engine
    if engine == "auto":
        engine = "node" if shutil.which("node") else "python"
    sids = [r["series_id"] for r in sel]
    print(f"Selected {len(sids)} series (scope={a.scope}, teams={teams}, engine={engine}, workers={a.workers})", flush=True)

    n = max(1, a.workers)
    batches = [sids[i::n] for i in range(n)]
    fn = run_node_batch if engine == "node" else python_batch
    results = []
    with ProcessPoolExecutor(n) as ex:
        for part in ex.map(fn, [(str(data_dir), b) for b in batches if b]):
            results.extend(part)
    t1 = time.time()
    print(f"Extraction finished in {t1 - t0:.1f}s", flush=True)

    facts = build_facts(results, series_meta, games_meta, team_names)
    d = facts["dicts"]
    disp = [team_names.get(tid, tid) for tid in d["teams"]]

    rounds_by_team = Counter(r[0] for r in facts["rounds"])
    games_by_team = defaultdict(set)
    series_by_team = defaultdict(set)
    game_series = {}
    for res in results:
        for g in res.get("games", []):
            game_series[g["id"]] = res["series_id"]
    maps_by_team = defaultdict(set)
    for r in facts["rounds"]:
        gid = d["games"][r[2]]
        games_by_team[r[0]].add(gid)
        series_by_team[r[0]].add(game_series.get(gid))
        maps_by_team[r[0]].add(r[4])

    team_list = []
    for i, tid in enumerate(d["teams"]):
        circ = facts["teamCircuit"][tid].most_common(1)
        team_list.append({
            "id": tid, "name": disp[i], "index": i,
            "circuit": circ[0][0] if circ else "?",
            "isCloud9": tid in CLOUD9_IDS,
            "series": len(series_by_team[i]), "games": len(games_by_team[i]), "rounds": rounds_by_team[i],
            "maps": sorted(d["maps"][m] for m in maps_by_team[i]),
        })
    team_list.sort(key=lambda t: (not t["isCloud9"], t["circuit"], -t["rounds"], t["name"]))

    generated = datetime.now(timezone.utc).isoformat(timespec="seconds")
    st = facts["stats"]
    counts = {
        "series": st["series"], "games": len(facts["games"]), "rounds": st["rounds"],
        "teamRounds": len(facts["rounds"]), "teams": len(d["teams"]), "maps": len(d["maps"]),
        "players": len(d["players"]), "casts": len(facts["casts"]), "operatorSamples": len(facts["operator"]),
        "rollbackEvents": st["undoEvents"], "revertedOriginals": st["revertedOriginals"], "rolledBackGames": st["rolledBackGames"],
    }
    notes = [
        "Ability markers are CAST POSITIONS (where the player stood and aimed when the ability was used), not reconstructed landing points.",
        "Operator setup windows are seconds after the barrier dropped (round-ended-freezetime): 0-20s and 20-40s.",
        "GRID rollback events (types containing '!') are applied: the reverted original event is removed via revertedEventId, and maps removed by series-!started-game are dropped.",
        "GRID data (c) GRID Esports; licensed only for the Sky's The Limit 2026 hackathon. Only aggregates are included here.",
    ]
    columns = {"rounds": ROUND_COLS, "casts": CAST_COLS, "operator": OP_COLS}
    index = {
        "schemaVersion": 1, "generatedAt": generated,
        "scope": {"scope": a.scope, "teams": teams, "seriesSelected": len(sids)},
        "counts": counts, "teams": team_list,
        "cloud9": [{"id": t["id"], "name": t["name"]} for t in team_list if t["isCloud9"]],
        "maps": [{"name": m, "bounds": facts["mapBounds"].get(m)} for m in d["maps"]],
        "patches": d["patches"], "tournaments": d["tournaments"], "columns": columns, "categories": CATEGORIES,
        "build": {"engine": engine, "workers": n, "extractSeconds": round(t1 - t0, 1)},
        "notes": notes,
    }
    briefs = {
        "schemaVersion": 1, "generatedAt": generated,
        "dicts": d | {"teamNames": disp, "playerNames": [facts["playerNames"].get(pid, pid) for pid in d["players"]]},
        "columns": columns, "categories": CATEGORIES, "sides": ["defender", "attacker"],
        "windows": ["0-20s", "20-40s"], "phases": ["buy", "live"],
        "mapBounds": facts["mapBounds"],
        "rounds": facts["rounds"], "casts": facts["casts"], "operator": facts["operator"], "notes": notes,
    }
    errs = validate_schema(index, briefs)
    if errs:
        print("SCHEMA ERRORS:", errs)
        sys.exit(1)

    (out / "index.json").write_text(json.dumps(index, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    (out / "briefs.json").write_text(json.dumps(briefs, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")

    tdir = out / "teams"
    if tdir.exists():
        shutil.rmtree(tdir)
    tdir.mkdir()
    r_team, c_team, o_team = defaultdict(list), defaultdict(list), defaultdict(list)
    for r in facts["rounds"]:
        r_team[r[0]].append(r)
    for r in facts["casts"]:
        c_team[r[0]].append(r)
    for r in facts["operator"]:
        o_team[r[0]].append(r)
    for i, tid in enumerate(d["teams"]):
        payload = {"schemaVersion": 1, "team": {"id": tid, "name": disp[i], "index": i}, "dicts": briefs["dicts"],
                   "columns": columns, "categories": CATEGORIES, "mapBounds": facts["mapBounds"],
                   "rounds": r_team[i], "casts": c_team[i], "operator": o_team[i]}
        (tdir / f"{tid}.json").write_text(json.dumps(payload, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")

    t2 = time.time()
    size = sum(p.stat().st_size for p in out.rglob("*.json"))
    print(json.dumps({"counts": counts, "stats": dict(st), "cloud9": index["cloud9"],
                      "teams": [(t["name"], t["circuit"], t["series"], t["games"], t["rounds"]) for t in team_list],
                      "maps": d["maps"], "outputBytes": size, "totalSeconds": round(t2 - t0, 1)}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
