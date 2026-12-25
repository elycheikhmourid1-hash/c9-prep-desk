import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "pipeline"))

import build_aggregates as bp  # noqa: E402

BOUNDS = {"min": {"x": 0.0, "y": 0.0}, "max": {"x": 1000.0, "y": 2000.0}}


def ev(id_, type_, **kw):
    return {"id": id_, "type": type_, **kw}


def test_collect_rollbacks_uses_reverted_event_id():
    events = [
        ev("a", "player-used-ability"),
        ev("b", "game-started-round"),
        ev("c", "series-started-game", target={"type": "game", "id": "G1"}),
        ev("u1", "player-!used-ability", revertedEventId="a"),
        ev("u2", "game-!started-round", revertedEventId="b"),
        ev("u3", "series-!started-game", revertedEventId="c", target={"type": "game", "id": "G1"}),
    ]
    reverted, games = bp.collect_rollbacks(events)
    assert reverted == {"a", "b", "c"}
    assert games == {"G1"}


def test_is_undo_detects_bang_events():
    for t in ("player-!used-ability", "game-!started-round", "round-!ended-freezetime", "series-!started-game"):
        assert bp.is_undo({"type": t})
    for t in ("player-used-ability", "game-started-round", "round-ended-freezetime"):
        assert not bp.is_undo({"type": t})


def test_rollback_replay_drops_originals_only():
    """Simulate a round that is played, rolled back event-by-event, then replayed."""
    stream = [
        ev("r1", "game-started-round"),
        ev("c1", "player-used-ability"),
        ev("c2", "player-used-ability"),
        ev("x1", "player-!used-ability", revertedEventId="c2"),
        ev("x2", "player-!used-ability", revertedEventId="c1"),
        ev("c3", "player-used-ability"),
    ]
    reverted, _ = bp.collect_rollbacks(stream)
    kept = [e["id"] for e in stream if e["id"] not in reverted and not bp.is_undo(e)]
    assert kept == ["r1", "c3"]


class TestWindows:
    def test_buckets(self):
        assert bp.bucket_window(0) == 0
        assert bp.bucket_window(19.99) == 0
        assert bp.bucket_window(20) == 1
        assert bp.bucket_window(39.99) == 1
        assert bp.bucket_window(40) is None
        assert bp.bucket_window(75) is None

    def test_buy_phase_and_missing(self):
        assert bp.bucket_window(-3) is None
        assert bp.bucket_window(None) is None


def test_evidence_formatting():
    e = bp.evidence(38, 62, "defensive rounds")
    assert e["label"] == "38 of 62 defensive rounds (61.3%)"
    assert (e["count"], e["total"]) == (38, 62)
    assert bp.evidence(0, 0)["label"] == "0 of 0 rounds (0%)"
    assert bp.evidence(5, 10)["pct"] == 50.0


def test_normalize_point_and_view():
    assert bp.normalize_point(0, 0, BOUNDS) == (0.0, 1.0)
    assert bp.normalize_point(1000, 2000, BOUNDS) == (1.0, 0.0)
    assert bp.normalize_point(500, 1000, BOUNDS) == (0.5, 0.5)
    ax, ay = bp.normalize_view(0, 1, BOUNDS)  # aiming +y (north) -> up on screen
    assert ax == 0 and ay == -1
    ax, ay = bp.normalize_view(1, 0, BOUNDS)
    assert ax == 1 and ay == 0


def test_pick_cast_frame_quality_rules():
    ok = {"q": "ok", "i": {"position": {"x": 1, "y": 2}, "view": {"x": 1, "y": 0}},
          "b": {"offset_ms": -50, "position": {"x": 0, "y": 0}}, "a": {"offset_ms": 150, "position": {"x": 3, "y": 3}}}
    assert bp.pick_cast_frame(ok)[0] == {"x": 1, "y": 2}
    gap = dict(ok, q="gap_exceeded", a={"offset_ms": 5000, "position": {"x": 9, "y": 9}, "view": None})
    assert bp.pick_cast_frame(gap)[0] == {"x": 0, "y": 0}
    assert bp.pick_cast_frame(None) == (None, None, "no_supplement")
    compact = {"q": "ok", "p": [5, 6], "v": [0, 1]}
    pos, view, q = bp.pick_cast_frame(compact)
    assert pos == {"x": 5, "y": 6} and view == {"x": 0, "y": 1} and q == "ok"


def test_ability_taxonomy_puts_sentinels_first():
    for ab in ("trapwire", "alarmbot", "turret", "razorvine", "trademark", "sonic-sensor", "barrier-orb"):
        assert bp.ABILITY_CATEGORY[ab] == "sentinel"
    assert bp.ABILITY_CATEGORY["recon-bolt"] == "recon"
    assert bp.ABILITY_CATEGORY["dark-cover"] == "smoke"
    assert bp.CATEGORIES[0] == "sentinel"


def test_series_selection_default_covers_cloud9():
    rows = [
        {"series_id": "1", "event": "VCT Americas - Stage 1 2025", "teams": "Cloud9 vs NRG"},
        {"series_id": "2", "event": "Game Changers NA - Split 2 2026", "teams": "Cloud9 GC vs ROSO GC"},
        {"series_id": "3", "event": "Game Changers BR - Split 1 2025", "teams": "A vs B"},
        {"series_id": "4", "event": "VCT Americas - Kickoff 2025", "teams": "Sentinels vs G2 Esports"},
    ]
    ids = [r["series_id"] for r in bp.select_series(rows, "default", None, None)]
    assert ids == ["1", "2", "4"]
    ids = [r["series_id"] for r in bp.select_series(rows, "default", ["cloud9"], None)]
    assert ids == ["1", "2"]
    assert len(bp.select_series(rows, "all", None, 2)) == 2


def _min_index():
    return {"schemaVersion": 1, "generatedAt": "x", "counts": {"series": 1, "games": 1, "rounds": 1, "teams": 1, "maps": 1},
            "teams": [], "maps": [], "patches": [], "tournaments": [], "columns": {}, "notes": []}


def _min_briefs():
    return {"dicts": {"teams": ["79"]}, "columns": {"rounds": bp.ROUND_COLS, "casts": bp.CAST_COLS, "operator": bp.OP_COLS},
            "categories": bp.CATEGORIES, "mapBounds": {},
            "rounds": [[0, -1, 0, 1, 0, 0, 0, 0, 1, 0, -1, -1, 0, 0, 1]],
            "casts": [[0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0.5, 0.5, 1, 0, 0, -5, 0]],
            "operator": [[0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0.2, 0.3, 25.0]]}


def test_schema_validator_accepts_valid_and_rejects_broken():
    assert bp.validate_schema(_min_index(), _min_briefs()) == []
    bad = _min_briefs()
    bad["operator"][0][9] = 7
    assert any("window" in e for e in bp.validate_schema(_min_index(), bad))
    bad = _min_briefs()
    bad["rounds"][0] = bad["rounds"][0][:-1]
    assert any("fields" in e for e in bp.validate_schema(_min_index(), bad))
    idx = _min_index()
    del idx["counts"]["maps"]
    assert any("maps" in e for e in bp.validate_schema(idx, _min_briefs()))


DATA = ROOT / "web" / "public" / "data"


@pytest.mark.skipif(not (DATA / "index.json").exists(), reason="aggregates not built yet")
def test_generated_outputs_are_valid_and_include_cloud9():
    index = json.loads((DATA / "index.json").read_text())
    # briefs.json is a local pipeline output (not shipped); the web app loads the per-team slices.
    if (DATA / "briefs.json").exists():
        briefs = json.loads((DATA / "briefs.json").read_text())
        assert bp.validate_schema(index, briefs) == []
    c9_ids = [t["id"] for t in index["teams"] if t["isCloud9"]]
    briefs = {"rounds": [], "operator": []}
    for tid in c9_ids:
        part = json.loads((DATA / "teams" / f"{tid}.json").read_text())
        assert part["team"]["id"] == tid
        assert part["rounds"] and all(r[0] == part["team"]["index"] for r in part["rounds"])
        briefs["rounds"] += part["rounds"]
        briefs["operator"] += part["operator"]
    names = {t["name"] for t in index["teams"]}
    assert "Cloud9" in names and "Cloud9 GC" in names
    assert index["counts"]["rounds"] > 0 and index["counts"]["casts"] > 0
    c9 = {t["index"] for t in index["teams"] if t["isCloud9"]}
    assert any(r[0] in c9 for r in briefs["rounds"])
    assert {r[9] for r in briefs["operator"]} <= {0, 1}
    for t in index["teams"]:
        assert (DATA / "teams" / f"{t['id']}.json").exists()
    assert any("CAST POSITIONS" in n for n in index["notes"])


def test_raw_grid_data_is_not_inside_project():
    assert not list(ROOT.rglob("*.zst"))
    gi = (ROOT / ".gitignore").read_text()
    assert "*.zst" in gi and "grid-data" in gi
