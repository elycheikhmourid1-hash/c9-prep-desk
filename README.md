# C9 Prep Desk

Coach-facing VALORANT pre-match brief for **Cloud9 × JetBrains: Sky's The Limit Hackathon 2026**,
Category 1 — *VALORANT Tactical Scouting, Utility Placement & Operator Profiler*.

A Cloud9 coach picks a team (an opponent, or Cloud9 / Cloud9 GC for self-scouting), a map and a side,
and gets a one-page brief that answers three questions, each with its evidence (rounds analyzed, event
count, percentage):

1. **Where does their utility get cast?** Sentinel / placeable utility first (Cypher, Killjoy, Vyse, Chamber,
   Deadlock, Sage), then recon and smokes — heatmap, cast positions and aim arrows on a 2D tactical map.
   Markers are **cast positions** (where the player stood and aimed), **not reconstructed landing points**.
2. **Who holds the Operator and where do they set up?** Buy/possession rate, primary holder and agent,
   and defensive setup positions split into **0–20s** and **20–40s** after the barrier drops.
3. **What should we do about it — and are we predictable ourselves?** An anti-strat panel with concrete
   tendencies and coach counter-responses, plus a Cloud9 / Cloud9 GC self-scout mode.

It is deliberately **not a chatbot**.

## Repository layout

```
c9-prep-desk/
├── pipeline/
│   ├── build_aggregates.py   # parallel aggregate builder (CLI)
│   └── extract_series.mjs    # fast per-series extractor used by the builder when Node.js is available
├── tests/test_pipeline.py    # pytest suite
├── web/                      # React + Vite + TypeScript static app
│   ├── src/
│   └── public/data/          # lightweight aggregates: index.json, teams/<id>.json
├── METHODOLOGY.md
├── LICENSE                   # MIT
└── requirements.txt
```

## Data (kept outside this repository)

The official GRID dataset (`stl-hackathon-2026-grid-starter`) is licensed only for the hackathon and must
never be committed. Keep it **outside** this folder, e.g.:

```
cloud9-hackathon/
├── grid-data/stl-hackathon-2026-grid-starter/   # raw GRID data (gitignored, never copied here)
└── c9-prep-desk/                                # this project
```

The builder refuses to read data from inside the project directory. Only small aggregate JSON files are
written to `web/public/data/`.

## Setup and run

Requirements: Python 3.10+, Node.js 18+ (Node 22+ for built-in zstd; used as the fast JSON engine),
optionally Node for the web app.

```bash
# 1. Python environment
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt

# 2. Build aggregates from the local GRID data (default: all VCT Americas + Game Changers NA series,
#    which covers Cloud9, Cloud9 GC and all their opponents)
python pipeline/build_aggregates.py
python pipeline/build_aggregates.py --teams "Cloud9,Sentinels" --max-series 20   # smaller runs
python pipeline/build_aggregates.py --scope all --engine python                  # pure-Python fallback

# 3. Tests
python -m pytest -q tests

# 4. Web app
cd web
npm install
npm run dev        # local dev server
npm run build      # tsc --noEmit + static build into web/dist (deployable to Vercel at $0)
npm run preview    # serve web/dist locally
```

CLI flags: `--data-dir` (or env `STL_DATA_DIR`), `--scope default|americas|gc-na|all|cloud9`, `--teams`,
`--max-series`, `--workers`, `--engine auto|node|python`, `--out`.

## Using the brief

- **Filters:** Team/Opponent, Cloud9 self-scout toggle (Cloud9 / Cloud9 GC), Map, Side (Defense / Attack /
  Both), Player, Agent, Patch, Tournament, pistol-round exclusion.
- **Map:** toggle heatmap, cast positions, aim arrows and Operator setups (0–20s red, 20–40s green).
- **Print / export 1-page brief:** uses the browser print dialog (landscape letter) to print or save as PDF.

## Live demo

See the repository description / Devpost page for the live Vercel URL (added after deployment).

## Data files in this repository

`web/public/data/index.json` is the catalog (teams, maps, counts). `web/public/data/teams/<teamId>.json`
are per-team aggregate slices; the web app loads `index.json` plus the slice for the selected team.
The combined `web/public/data/briefs.json` produced by the pipeline is a local output and is gitignored
because it duplicates the per-team slices. All of these are aggregate statistics, not raw GRID events.

## Tooling notes

- **JetBrains PyCharm 2026.3.2** (unified PyCharm, build PY-263.9005.85, free Linux download, no license
  or card) was installed on the build machine and used to open this project and run PyCharm's offline
  code inspection (`bin/inspect.sh`) over the `pipeline/` sources. That run created the committed
  `.idea/` project folder (`.idea/modules.xml`, `.idea/c9-prep-desk.iml`,
  `.idea/inspectionProfiles/profiles_settings.xml`, `.idea/.gitignore`). The inspection reported style
  warnings only (PEP 8 naming, shadowed names, unused parameter) and no errors.
- JetBrains AI Assistant, Junie and JetBrains Air were **not** used.
- The pipeline and web app were otherwise written and run with Python, Node.js, React, Vite and TypeScript.
- No paid APIs, no card, $0 cost.

## License

Code: MIT (see `LICENSE`). GRID match data is © GRID Esports and governed by the hackathon data license;
it is not included in this repository.
