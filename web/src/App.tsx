import { useEffect, useMemo, useState } from "react";
import TacticalMap, { CAT_COLORS, WIN_COLORS } from "./TacticalMap";
import { C, R, displayTeam, loadTeam, loadIndex, titleCase, type Briefs, type IndexJson } from "./data";
import {
  buildInsights,
  evidence,
  operatorProfile,
  rosterRounds,
  selectCasts,
  selectOperatorSamples,
  selectRounds,
  utilitySummary,
  type Evidence,
  type Filters,
} from "./analysis";

type View = "brief" | "utility" | "operator" | "antistrat";

function Pill({ e }: { e: Evidence }) {
  return (
    <span className="pill" title={`${e.count} events / ${e.total} ${e.unit}`}>
      {e.label}
    </span>
  );
}

function Select<T extends string | number>(props: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
}) {
  return (
    <label className="filter">
      <span>{props.label}</span>
      <select
        value={String(props.value)}
        onChange={(e) => {
          const raw = e.target.value;
          const found = props.options.find((o) => String(o.value) === raw);
          if (found) props.onChange(found.value);
        }}
      >
        {props.options.map((o) => (
          <option key={String(o.value)} value={String(o.value)}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export default function App() {
  const [index, setIndex] = useState<IndexJson | null>(null);
  const [briefs, setBriefs] = useState<Briefs | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [teamId, setTeamId] = useState<string>("");
  const [selfScout, setSelfScout] = useState(false);
  const [mapIdx, setMapIdx] = useState<number | null>(null);
  const [side, setSide] = useState<number | null>(0);
  const [player, setPlayer] = useState<number | null>(null);
  const [agent, setAgent] = useState<number | null>(null);
  const [patch, setPatch] = useState<number | null>(null);
  const [tournament, setTournament] = useState<number | null>(null);
  const [category, setCategory] = useState<number | null>(0);
  const [ability, setAbility] = useState<number | null>(null);
  const [excludePistol, setExcludePistol] = useState(false);
  const [view, setView] = useState<View>("brief");
  const [layers, setLayers] = useState({ heat: true, points: true, arrows: true, operator: true });

  useEffect(() => {
    loadIndex()
      .then((i) => {
        setIndex(i);
        const sen = i.teams.find((t) => t.name === "Sentinels") ?? i.teams.find((t) => !t.isCloud9) ?? i.teams[0];
        setTeamId(sen.id);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    if (!teamId) return;
    let cancelled = false;
    setBriefs(null);
    loadTeam(teamId)
      .then((b) => {
        if (!cancelled) setBriefs(b);
      })
      .catch((e: Error) => setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [teamId]);

  const team = index?.teams.find((t) => t.id === teamId) ?? null;
  const teamIdx = team?.index ?? -1;

  // maps played by this team
  const teamMaps = useMemo(() => {
    if (!briefs || teamIdx < 0) return [] as { idx: number; name: string; rounds: number }[];
    const m = new Map<number, number>();
    for (const r of briefs.rounds) if (r[R.team] === teamIdx) m.set(r[R.map], (m.get(r[R.map]) ?? 0) + 1);
    return [...m.entries()].map(([idx, rounds]) => ({ idx, name: briefs.dicts.maps[idx], rounds })).sort((a, b) => b.rounds - a.rounds);
  }, [briefs, teamIdx]);

  useEffect(() => {
    if (teamMaps.length && (mapIdx === null || !teamMaps.some((m) => m.idx === mapIdx))) setMapIdx(teamMaps[0].idx);
  }, [teamMaps, mapIdx]);

  const filters: Filters = {
    team: teamIdx,
    map: mapIdx,
    side,
    player,
    agent,
    patch,
    tournament,
    category,
    ability,
    excludePistol,
  };

  const model = useMemo(() => {
    if (!briefs || teamIdx < 0 || mapIdx === null) return null;
    const roster = rosterRounds(briefs, filters);
    const rounds = selectRounds(briefs, filters, roster);
    const casts = selectCasts(briefs, filters, rounds);
    const allCatCasts = selectCasts(briefs, { ...filters, category: null, ability: null }, rounds);
    const sentinel = utilitySummary(allCatCasts.filter((c) => c[C.category] === 0), rounds);
    const util = utilitySummary(allCatCasts, rounds);
    const shown = utilitySummary(casts, rounds);
    const samples = selectOperatorSamples(briefs, filters, rounds);
    const op = operatorProfile(filters, rounds, samples);
    return { rounds, casts, util, sentinel, shown, samples, op };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [briefs, teamIdx, mapIdx, side, player, agent, patch, tournament, category, ability, excludePistol]);

  const playerOptions = useMemo(() => {
    if (!briefs || teamIdx < 0) return [];
    const s = new Map<number, number>();
    for (const c of briefs.casts) if (c[C.team] === teamIdx) s.set(c[C.player], (s.get(c[C.player]) ?? 0) + 1);
    for (const r of briefs.rounds) if (r[R.team] === teamIdx && r[R.opHolder] >= 0) s.set(r[R.opHolder], (s.get(r[R.opHolder]) ?? 0) + 1);
    const names = briefs.dicts.playerNames ?? briefs.dicts.players;
    return [...s.entries()].sort((a, b) => b[1] - a[1]).map(([idx]) => ({ value: idx, label: names[idx] ?? briefs.dicts.players[idx] }));
  }, [briefs, teamIdx]);

  const agentOptions = useMemo(() => {
    if (!briefs || teamIdx < 0) return [];
    const s = new Map<number, number>();
    for (const c of briefs.casts) if (c[C.team] === teamIdx) s.set(c[C.agent], (s.get(c[C.agent]) ?? 0) + 1);
    return [...s.entries()].sort((a, b) => b[1] - a[1]).map(([idx]) => ({ value: idx, label: titleCase(briefs.dicts.agents[idx]) }));
  }, [briefs, teamIdx]);

  if (error) return <div className="loading">Could not load data: {error}</div>;
  if (!index || !briefs || !team) return <div className="loading">Loading C9 Prep Desk…</div>;

  const d = briefs.dicts;
  const playerName = (i: number) => (i < 0 ? "—" : (d.playerNames?.[i] ?? d.players[i] ?? "?"));
  const agentName = (i: number) => (i < 0 ? "—" : titleCase(d.agents[i] ?? "?"));
  const abilityName = (i: number) => titleCase((d.abilities[i] ?? "?").replace(/-/g, " "));
  const mapName = mapIdx !== null ? d.maps[mapIdx] : "";
  const teamName = displayTeam(team.name);
  const sideLabel = side === null ? "Both sides" : side === 0 ? "Defense" : "Attack";
  const isC9 = team.isCloud9 || selfScout;

  const insights = model
    ? buildInsights(model.rounds, model.util, model.sentinel, model.op, isC9, {
        team: teamName,
        player: playerName,
        agent: agentName,
        ability: abilityName,
        map: titleCase(mapName),
      })
    : [];

  const c9Teams = index.teams.filter((t) => t.isCloud9);
  const opponents = index.teams.filter((t) => !t.isCloud9);

  const filterSummary = [
    titleCase(mapName),
    sideLabel,
    player !== null ? playerName(player) : null,
    agent !== null ? agentName(agent) : null,
    patch !== null ? `Patch ${d.patches[patch]}` : null,
    tournament !== null ? d.tournaments[tournament] : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const roundsN = model?.rounds.rows.length ?? 0;
  const gamesN = model ? new Set(model.rounds.rows.map((r) => r[R.game])).size : 0;

  const utilityPanel = model && (
    <section className="panel">
      <header className="panel-head">
        <h2>Utility Placement & Ability Analysis</h2>
        <div className="pills">
          <Pill e={evidence(model.shown.roundsWithCast, roundsN, "rounds with these casts")} />
          <Pill e={evidence(model.shown.castCount, model.util.castCount, "casts shown")} />
        </div>
      </header>
      <p className="note">
        Markers show <strong>cast positions</strong> (where the player stood, arrow = aim direction at cast) from the GRID ability supplement —
        <strong> not reconstructed landing points</strong>. Buy-phase placements are included.
      </p>
      <div className="chips">
        {[
          { v: null, l: "All utility" },
          { v: 0, l: "Sentinel / placeable" },
          { v: 1, l: "Recon" },
          { v: 2, l: "Smokes" },
        ].map((c) => (
          <button key={String(c.v)} className={category === c.v ? "chip active" : "chip"} onClick={() => { setCategory(c.v); setAbility(null); }}>
            {c.l}
          </button>
        ))}
        <select value={ability === null ? "" : String(ability)} onChange={(e) => setAbility(e.target.value === "" ? null : Number(e.target.value))}>
          <option value="">All abilities</option>
          {model.util.byAbility
            .filter((a) => category === null || a.category === category)
            .map((a) => (
              <option key={a.ability} value={a.ability}>
                {abilityName(a.ability)} ({a.count})
              </option>
            ))}
        </select>
      </div>
      <table className="mini">
        <thead>
          <tr><th>Ability</th><th>Type</th><th>Casts</th><th>Evidence</th></tr>
        </thead>
        <tbody>
          {model.shown.byAbility.slice(0, 6).map((a) => (
            <tr key={a.ability}>
              <td><span className="dot" style={{ background: CAT_COLORS[a.category] }} />{abilityName(a.ability)}</td>
              <td>{briefs.categories[a.category]}</td>
              <td>{a.count}</td>
              <td><Pill e={evidence(a.rounds, roundsN, "rounds")} /></td>
            </tr>
          ))}
          {model.shown.byAbility.length === 0 && <tr><td colSpan={4}>No casts match this filter.</td></tr>}
        </tbody>
      </table>
      {model.shown.zones[0] && (
        <p className="zone-line">
          Top zone: <strong>{model.shown.zones[0].name}</strong>{" "}
          <Pill e={evidence(model.shown.zones[0].rounds, model.shown.roundsWithCast, "rounds with these casts")} />
        </p>
      )}
      <p className="muted">{model.shown.buyPhaseShare.label}</p>
    </section>
  );

  const operatorPanel = model && (
    <section className="panel">
      <header className="panel-head">
        <h2>Operator Profiler</h2>
        <div className="pills"><Pill e={model.op.buyRate} /></div>
      </header>
      <div className="stat-grid">
        <div className="stat"><span>Operator rounds</span><strong>{model.op.roundsWithOp}</strong><small>of {model.op.roundsAnalyzed} {model.op.sideLabel}</small></div>
        <div className="stat"><span>Buy / possession rate</span><strong>{model.op.buyRate.pct}%</strong><small>{model.op.buyRate.label}</small></div>
        <div className="stat"><span>Primary holder</span><strong>{model.op.primaryHolder ? playerName(model.op.primaryHolder.player) : "—"}</strong>
          <small>{model.op.primaryHolder ? `${agentName(model.op.primaryHolder.agent)} · ${model.op.primaryHolder.rounds} of ${model.op.roundsWithOp} Operator rounds` : "no Operator rounds"}</small></div>
        <div className="stat"><span>Win rate w/ vs w/o Op</span><strong>{model.op.winWithOp.pct}% / {model.op.winWithoutOp.pct}%</strong><small>{model.op.winWithOp.label}</small></div>
      </div>
      <div className="windows">
        {model.op.windows.map((w) => (
          <div className="window" key={w.window}>
            <h3><span className="dot" style={{ background: WIN_COLORS[w.window] }} />Setup {w.label}</h3>
            {w.topZone ? (
              <p>Most common zone: <strong>{w.topZone.name}</strong> <Pill e={evidence(w.topZone.rounds, w.roundsWithSample, `Operator rounds (${w.label})`)} /></p>
            ) : (
              <p className="muted">No Operator position samples in this window.</p>
            )}
            <ul className="zones">
              {w.zones.slice(1, 3).map((z) => (
                <li key={z.cell}>{z.name} <Pill e={evidence(z.rounds, w.roundsWithSample, "rounds")} /></li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      {model.op.holders.length > 1 && (
        <p className="muted">Other holders: {model.op.holders.slice(1, 4).map((h) => `${playerName(h.player)} (${h.rounds})`).join(", ")}</p>
      )}
      <p className="note">Possession = Operator in inventory when the barrier drops. Windows are seconds after the barrier drop; positions sampled while the holder is alive (max one sample per ~2s).</p>
    </section>
  );

  const insightList = (
    <ol className="insights">
      {insights.slice(0, view === "brief" ? 4 : 8).map((ins) => (
        <li key={ins.id} className={`insight ${ins.kind}`}>
          <div className="insight-title">{ins.title}</div>
          <div className="insight-detail">{ins.detail}</div>
          <div className="insight-response"><span>{isC9 ? "Self-scout action" : "Coach response"}:</span> {ins.response}</div>
          <div className="pills">{ins.evidence.map((e, i) => <Pill key={i} e={e} />)}</div>
        </li>
      ))}
      {insights.length === 0 && <li className="muted">Not enough rounds in this filter to surface tendencies.</li>}
    </ol>
  );

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="logo">C9</div>
          <div>
            <h1>C9 Prep Desk</h1>
            <p>VALORANT tactical pre-match brief · official GRID data · {index.counts.series} series / {index.counts.games} maps / {index.counts.rounds} rounds</p>
          </div>
        </div>
        <div className="top-actions">
          <nav className="tabs">
            {([["brief", "Pre-Match Brief"], ["utility", "Utility"], ["operator", "Operator"], ["antistrat", isC9 ? "Self-Scout" : "Anti-Strat"]] as [View, string][]).map(([v, l]) => (
              <button key={v} className={view === v ? "tab active" : "tab"} onClick={() => setView(v)}>{l}</button>
            ))}
          </nav>
          <button className="print-btn" onClick={() => window.print()}>Print / export 1-page brief</button>
        </div>
      </header>

      <section className="filters">
        <Select label="Team / Opponent" value={teamId} onChange={(v) => { setTeamId(v); setPlayer(null); setAgent(null); setSelfScout(false); }}
          options={[
            ...c9Teams.map((t) => ({ value: t.id, label: `${t.name} (self-scout)` })),
            ...opponents.map((t) => {
              const dup = opponents.filter((o) => o.name === t.name).length > 1;
              return { value: t.id, label: `${displayTeam(t.name)}${dup ? ` [team ${t.id}]` : ""} · ${t.circuit === "VCT Americas" ? "VCT Americas" : "GC NA"}` };
            }),
          ]} />
        <div className="filter toggle">
          <span>Cloud9 self-scout</span>
          <div className="seg">
            {c9Teams.map((t) => (
              <button key={t.id} className={teamId === t.id ? "active" : ""} onClick={() => { setTeamId(t.id); setSelfScout(true); setPlayer(null); setAgent(null); }}>{t.name}</button>
            ))}
          </div>
        </div>
        <Select label="Map" value={mapIdx ?? -1} onChange={(v) => setMapIdx(v)} options={teamMaps.map((m) => ({ value: m.idx, label: `${titleCase(m.name)} (${m.rounds} rds)` }))} />
        <Select label="Side" value={side === null ? -1 : side} onChange={(v) => setSide(v === -1 ? null : v)}
          options={[{ value: 0, label: "Defense" }, { value: 1, label: "Attack" }, { value: -1, label: "Both sides" }]} />
        <Select label="Player" value={player ?? -1} onChange={(v) => setPlayer(v === -1 ? null : v)} options={[{ value: -1, label: "All players" }, ...playerOptions]} />
        <Select label="Agent" value={agent ?? -1} onChange={(v) => setAgent(v === -1 ? null : v)} options={[{ value: -1, label: "All agents" }, ...agentOptions]} />
        <Select label="Patch" value={patch ?? -1} onChange={(v) => setPatch(v === -1 ? null : v)}
          options={[{ value: -1, label: "All patches" }, ...d.patches.map((p, i) => ({ value: i, label: p })).sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))]} />
        <Select label="Tournament" value={tournament ?? -1} onChange={(v) => setTournament(v === -1 ? null : v)}
          options={[{ value: -1, label: "All tournaments" }, ...d.tournaments.map((p, i) => ({ value: i, label: p }))]} />
        <label className="filter check"><input type="checkbox" checked={excludePistol} onChange={(e) => setExcludePistol(e.target.checked)} /> Exclude pistol rounds</label>
      </section>

      <section className="brief-head">
        <div>
          <div className="eyebrow">{isC9 ? "SELF-SCOUT" : "OPPONENT SCOUT"} · PRE-MATCH BRIEF</div>
          <h2>{teamName} <span className="vs">{isC9 ? "— how predictable are we?" : "— what Cloud9 should expect"}</span></h2>
          <p className="muted">{filterSummary}</p>
        </div>
        <div className="pills big">
          <span className="pill">{roundsN} rounds analyzed</span>
          <span className="pill">{gamesN} maps played</span>
          <span className="pill">{team.series} series in dataset</span>
        </div>
      </section>

      <main className={`layout view-${view}`}>
        <div className="map-col">
          <div className="map-toolbar">
            {([["heat", "Heatmap"], ["points", "Cast positions"], ["arrows", "Aim arrows"], ["operator", "Operator setups"]] as [keyof typeof layers, string][]).map(([k, l]) => (
              <label key={k}><input type="checkbox" checked={layers[k]} onChange={(e) => setLayers({ ...layers, [k]: e.target.checked })} /> {l}</label>
            ))}
          </div>
          {model && (
            <TacticalMap
              mapName={mapName}
              casts={view === "operator" ? [] : model.casts}
              opSamples={view === "utility" ? [] : model.samples}
              showHeat={layers.heat && view !== "operator"}
              showPoints={layers.points}
              showArrows={layers.arrows}
              showOperator={layers.operator}
              categories={briefs.categories}
              abilityName={abilityName}
              playerName={playerName}
            />
          )}
          <div className="legend">
            <span><i style={{ background: CAT_COLORS[0] }} /> Sentinel / placeable cast</span>
            <span><i style={{ background: CAT_COLORS[1] }} /> Recon cast</span>
            <span><i style={{ background: CAT_COLORS[2] }} /> Smoke cast</span>
            <span><i className="diamond" style={{ background: WIN_COLORS[0] }} /> Operator 0–20s</span>
            <span><i className="diamond" style={{ background: WIN_COLORS[1] }} /> Operator 20–40s</span>
          </div>
          <p className="note small">Cast position ≠ landing point. Map outline art is intentionally omitted (no Riot assets); coordinates are normalized to the GRID map bounds.</p>
        </div>

        <div className="panels">
          {(view === "brief" || view === "antistrat") && (
            <section className="panel">
              <header className="panel-head">
                <h2>{isC9 ? "Cloud9 Self-Scout — predictable tendencies" : "Anti-Strat Panel — coach responses"}</h2>
              </header>
              {insightList}
            </section>
          )}
          {(view === "brief" || view === "utility") && utilityPanel}
          {(view === "brief" || view === "operator") && operatorPanel}
          {view === "utility" && (
            <section className="panel"><header className="panel-head"><h2>Utility tendencies</h2></header>{insightList}</section>
          )}
        </div>
      </main>

      <footer className="foot">
        <span>Data: GRID Esports — Sky's The Limit 2026 hackathon dataset (used under the hackathon license; aggregates only).</span>
        <span>Generated {new Date(index.generatedAt).toLocaleString()}</span>
      </footer>
    </div>
  );
}
