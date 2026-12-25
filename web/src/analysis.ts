import { C, O, R, SIDE_DEF, type Briefs } from "./data";

export interface Filters {
  team: number; // team index
  map: number | null;
  side: number | null; // null = both
  player: number | null;
  agent: number | null;
  patch: number | null;
  tournament: number | null;
  category: number | null; // ability category
  ability: number | null;
  excludePistol: boolean;
}

export interface Evidence {
  count: number;
  total: number;
  pct: number;
  unit: string;
  label: string;
}

export function evidence(count: number, total: number, unit = "rounds"): Evidence {
  const pct = total ? Math.round((1000 * count) / total) / 10 : 0;
  const pctText = Number.isInteger(pct) ? String(pct) : pct.toFixed(1);
  return { count, total, pct, unit, label: `${count} of ${total} ${unit} (${pctText}%)` };
}

export function bucketWindow(elapsed: number): 0 | 1 | null {
  if (elapsed < 0) return null;
  if (elapsed < 20) return 0;
  if (elapsed < 40) return 1;
  return null;
}

const roundKey = (game: number, round: number) => game * 100 + round;

function commonMatch(row: number[], f: Filters, cols: { map: number; side: number; patch: number; tournament: number }) {
  if (f.map !== null && row[cols.map] !== f.map) return false;
  if (f.side !== null && row[cols.side] !== f.side) return false;
  if (f.patch !== null && row[cols.patch] !== f.patch) return false;
  if (f.tournament !== null && row[cols.tournament] !== f.tournament) return false;
  return true;
}

export interface RoundSet {
  rows: number[][];
  keys: Set<number>;
}

/** Rounds played by the filtered team (team perspective). Player/agent filters keep rounds where that player/agent appears for the team. */
export function selectRounds(b: Briefs, f: Filters, roster?: Map<number, Set<number>>): RoundSet {
  const rows: number[][] = [];
  const keys = new Set<number>();
  for (const r of b.rounds) {
    if (r[R.team] !== f.team) continue;
    if (!commonMatch(r, f, R)) continue;
    if (f.excludePistol && r[R.pistol]) continue;
    const k = roundKey(r[R.game], r[R.round]);
    if (roster && !roster.get(k)?.size) continue;
    rows.push(r);
    keys.add(k);
  }
  return { rows, keys };
}

/** For player/agent filters: rounds (of this team) in which the player/agent played, derived from casts + operator samples + round operator holder. */
export function rosterRounds(b: Briefs, f: Filters): Map<number, Set<number>> | undefined {
  if (f.player === null && f.agent === null) return undefined;
  const m = new Map<number, Set<number>>();
  const add = (g: number, r: number, p: number) => {
    const k = roundKey(g, r);
    if (!m.has(k)) m.set(k, new Set());
    m.get(k)!.add(p);
  };
  const ok = (p: number, a: number) => (f.player === null || p === f.player) && (f.agent === null || a === f.agent);
  for (const c of b.casts) if (c[C.team] === f.team && ok(c[C.player], c[C.agent])) add(c[C.game], c[C.round], c[C.player]);
  for (const o of b.operator) if (o[O.team] === f.team && ok(o[O.player], o[O.agent])) add(o[O.game], o[O.round], o[O.player]);
  for (const r of b.rounds)
    if (r[R.team] === f.team && r[R.opHolder] >= 0 && ok(r[R.opHolder], r[R.opAgent])) add(r[R.game], r[R.round], r[R.opHolder]);
  return m;
}

export function selectCasts(b: Briefs, f: Filters, rounds: RoundSet): number[][] {
  return b.casts.filter((c) => {
    if (c[C.team] !== f.team) return false;
    if (!commonMatch(c, f, C)) return false;
    if (!rounds.keys.has(roundKey(c[C.game], c[C.round]))) return false;
    if (f.player !== null && c[C.player] !== f.player) return false;
    if (f.agent !== null && c[C.agent] !== f.agent) return false;
    if (f.category !== null && c[C.category] !== f.category) return false;
    if (f.ability !== null && c[C.ability] !== f.ability) return false;
    return true;
  });
}

export function selectOperatorSamples(b: Briefs, f: Filters, rounds: RoundSet): number[][] {
  return b.operator.filter((o) => {
    if (o[O.team] !== f.team) return false;
    if (!commonMatch(o, f, O)) return false;
    if (!rounds.keys.has(roundKey(o[O.game], o[O.round]))) return false;
    if (f.player !== null && o[O.player] !== f.player) return false;
    if (f.agent !== null && o[O.agent] !== f.agent) return false;
    return true;
  });
}

export interface Counted {
  key: number;
  count: number;
}

export function topCounts(values: number[], limit = 5): Counted[] {
  const m = new Map<number, number>();
  for (const v of values) if (v >= 0) m.set(v, (m.get(v) ?? 0) + 1);
  return [...m.entries()].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count).slice(0, limit);
}

export const GRID = 6;

export function cellOf(x: number, y: number, grid = GRID): number {
  const cx = Math.min(grid - 1, Math.max(0, Math.floor(x * grid)));
  const cy = Math.min(grid - 1, Math.max(0, Math.floor(y * grid)));
  return cy * grid + cx;
}

export function cellName(cell: number, grid = GRID): string {
  const cx = cell % grid;
  const cy = Math.floor(cell / grid);
  const h = cx < grid / 3 ? "left" : cx < (2 * grid) / 3 ? "center" : "right";
  const v = cy < grid / 3 ? "top" : cy < (2 * grid) / 3 ? "middle" : "bottom";
  // 6x6 grid -> columns A-F (left to right), rows 1-6 (top to bottom) on the normalized map
  return `${v}-${h} (cell ${String.fromCharCode(65 + cx)}${cy + 1})`;
}

export interface ZoneStat {
  cell: number;
  name: string;
  rounds: number; // distinct rounds with >=1 event in the cell
  events: number;
}

export function zoneStats(points: { x: number; y: number; key: number }[]): ZoneStat[] {
  const ev = new Map<number, number>();
  const rd = new Map<number, Set<number>>();
  for (const p of points) {
    const c = cellOf(p.x, p.y);
    ev.set(c, (ev.get(c) ?? 0) + 1);
    if (!rd.has(c)) rd.set(c, new Set());
    rd.get(c)!.add(p.key);
  }
  return [...ev.entries()]
    .map(([cell, events]) => ({ cell, name: cellName(cell), events, rounds: rd.get(cell)!.size }))
    .sort((a, b) => b.rounds - a.rounds || b.events - a.events);
}

export interface UtilitySummary {
  casts: number[][];
  castCount: number;
  roundsWithCast: number;
  roundsAnalyzed: number;
  byAbility: { ability: number; category: number; count: number; rounds: number }[];
  byAgent: Counted[];
  zones: ZoneStat[];
  buyPhaseShare: Evidence;
}

export function utilitySummary(casts: number[][], rounds: RoundSet): UtilitySummary {
  const rk = new Set(casts.map((c) => roundKey(c[C.game], c[C.round])));
  const ab = new Map<number, { category: number; count: number; rounds: Set<number> }>();
  for (const c of casts) {
    const a = c[C.ability];
    if (!ab.has(a)) ab.set(a, { category: c[C.category], count: 0, rounds: new Set() });
    const e = ab.get(a)!;
    e.count++;
    e.rounds.add(roundKey(c[C.game], c[C.round]));
  }
  const byAbility = [...ab.entries()]
    .map(([ability, e]) => ({ ability, category: e.category, count: e.count, rounds: e.rounds.size }))
    .sort((a, b2) => b2.count - a.count);
  const zones = zoneStats(casts.map((c) => ({ x: c[C.x], y: c[C.y], key: roundKey(c[C.game], c[C.round]) })));
  const buy = casts.filter((c) => c[C.phase] === 0).length;
  return {
    casts,
    castCount: casts.length,
    roundsWithCast: rk.size,
    roundsAnalyzed: rounds.rows.length,
    byAbility,
    byAgent: topCounts(casts.map((c) => c[C.agent]), 6),
    zones,
    buyPhaseShare: evidence(buy, casts.length, "casts in buy phase"),
  };
}

export interface OperatorProfile {
  sideLabel: string;
  roundsAnalyzed: number;
  roundsWithOp: number;
  buyRate: Evidence;
  winWithOp: Evidence;
  winWithoutOp: Evidence;
  holders: { player: number; agent: number; rounds: number }[];
  primaryHolder: { player: number; agent: number; rounds: number } | null;
  windows: {
    window: 0 | 1;
    label: string;
    roundsWithSample: number;
    samples: number[][];
    zones: ZoneStat[];
    topZone: ZoneStat | null;
  }[];
  opRounds: Set<number>;
}

export function operatorProfile(f: Filters, rounds: RoundSet, samples: number[][]): OperatorProfile {
  const rows = rounds.rows;
  const withOp = rows.filter((r) => r[R.opBought] === 1);
  const without = rows.filter((r) => r[R.opBought] !== 1);
  const holderMap = new Map<string, { player: number; agent: number; rounds: number }>();
  for (const r of withOp) {
    if (f.player !== null && r[R.opHolder] !== f.player) continue;
    if (f.agent !== null && r[R.opAgent] !== f.agent) continue;
    const k = `${r[R.opHolder]}`;
    if (!holderMap.has(k)) holderMap.set(k, { player: r[R.opHolder], agent: r[R.opAgent], rounds: 0 });
    holderMap.get(k)!.rounds++;
  }
  const holders = [...holderMap.values()].sort((a, b2) => b2.rounds - a.rounds);
  const windows = ([0, 1] as const).map((w) => {
    const s = samples.filter((o) => o[O.window] === w);
    const zones = zoneStats(s.map((o) => ({ x: o[O.x], y: o[O.y], key: roundKey(o[O.game], o[O.round]) })));
    return {
      window: w,
      label: w === 0 ? "0–20s" : "20–40s",
      roundsWithSample: new Set(s.map((o) => roundKey(o[O.game], o[O.round]))).size,
      samples: s,
      zones,
      topZone: zones[0] ?? null,
    };
  });
  const sideLabel = f.side === null ? "rounds" : f.side === SIDE_DEF ? "defensive rounds" : "attack rounds";
  return {
    sideLabel,
    roundsAnalyzed: rows.length,
    roundsWithOp: withOp.length,
    buyRate: evidence(withOp.length, rows.length, sideLabel),
    winWithOp: evidence(withOp.filter((r) => r[R.won]).length, withOp.length, "Operator rounds won"),
    winWithoutOp: evidence(without.filter((r) => r[R.won]).length, without.length, "non-Operator rounds won"),
    holders,
    primaryHolder: holders[0] ?? null,
    windows,
    opRounds: new Set(withOp.map((r) => roundKey(r[R.game], r[R.round]))),
  };
}

export interface Insight {
  id: string;
  kind: "utility" | "operator" | "tempo" | "results";
  title: string;
  detail: string;
  response: string;
  evidence: Evidence[];
  score: number;
}

/**
 * Anti-strat scoring: a tendency's score = concentration (share) x reliability.
 * reliability = min(1, rounds / 12) so small samples cannot dominate.
 * Only tendencies with >= 6 rounds of evidence are shown.
 */
export function tendencyScore(share: number, rounds: number): number {
  return share * Math.min(1, rounds / 12);
}

export function buildInsights(
  rounds: RoundSet,
  util: UtilitySummary,
  sentinel: UtilitySummary,
  op: OperatorProfile,
  selfScout: boolean,
  names: { team: string; player: (i: number) => string; agent: (i: number) => string; ability: (i: number) => string; map: string },
): Insight[] {
  const out: Insight[] = [];
  const rows = rounds.rows;
  const n = rows.length;
  if (n === 0) return out;
  const them = selfScout ? "we" : "they";
  const their = selfScout ? "our" : "their";

  // 1. Sentinel utility concentration
  if (sentinel.castCount >= 6 && sentinel.zones.length) {
    const z = sentinel.zones[0];
    const share = z.rounds / Math.max(1, sentinel.roundsWithCast);
    const topAb = sentinel.byAbility[0];
    out.push({
      id: "sentinel-zone",
      kind: "utility",
      title: `Sentinel utility clusters ${z.name} on ${names.map}`,
      detail: `${their} sentinel/placeable casts land in the ${z.name} zone in ${z.rounds} of ${sentinel.roundsWithCast} rounds with sentinel utility${topAb ? `; most used: ${names.ability(topAb.ability)} (${topAb.count} casts)` : ""}. Positions are cast positions, not landing points.`,
      response: selfScout
        ? `Self-scout: if ${z.rounds} of ${sentinel.roundsWithCast} rounds repeat the same ${z.name} setup, opponents can pre-clear it. Prepare 2 alternate setups for the next match.`
        : `Pre-clear the ${z.name} zone with recon or a drone before committing, and route the default away from it; expect ${topAb ? names.ability(topAb.ability) : "sentinel utility"} there.`,
      evidence: [evidence(z.rounds, sentinel.roundsWithCast, "rounds with sentinel utility"), evidence(sentinel.roundsWithCast, n, "rounds analyzed")],
      score: tendencyScore(share, sentinel.roundsWithCast),
    });
  }

  // 2. Smoke / recon concentration
  for (const [cat, label] of [[2, "Smoke"], [1, "Recon"]] as const) {
    const cs = util.casts.filter((c) => c[C.category] === cat && c[C.phase] === 1);
    if (cs.length < 6) continue;
    const zones = zoneStats(cs.map((c) => ({ x: c[C.x], y: c[C.y], key: roundKey(c[C.game], c[C.round]) })));
    const rr = new Set(cs.map((c) => roundKey(c[C.game], c[C.round]))).size;
    const z = zones[0];
    if (!z) continue;
    out.push({
      id: `${label}-zone`,
      kind: "utility",
      title: `${label} casts start mostly from the ${z.name} area`,
      detail: `${z.rounds} of ${rr} rounds with live-phase ${label.toLowerCase()} casts have one cast from the ${z.name} zone (cast position).`,
      response: selfScout
        ? `Self-scout: vary ${label.toLowerCase()} origins so opponents cannot read ${their} executes from where ${them} stand.`
        : `Use this to read ${their} intent: ${label.toLowerCase()} thrown from ${z.name} signals the setup; hold off utility until it appears.`,
      evidence: [evidence(z.rounds, rr, `rounds with ${label.toLowerCase()} casts`)],
      score: tendencyScore(z.rounds / Math.max(1, rr), rr) * 0.8,
    });
  }

  // 3. Operator
  if (op.roundsWithOp >= 3) {
    const share = op.roundsWithOp / n;
    const holder = op.primaryHolder;
    out.push({
      id: "operator-rate",
      kind: "operator",
      title: `Operator bought in ${op.buyRate.label}`,
      detail: `${holder ? `Primary holder: ${names.player(holder.player)} (${names.agent(holder.agent)}), ${holder.rounds} of ${op.roundsWithOp} Operator rounds. ` : ""}Win rate with Operator ${op.winWithOp.pct}% vs without ${op.winWithoutOp.pct}%.`,
      response: selfScout
        ? `Self-scout: ${their} Operator rounds are ${share > 0.2 ? "frequent" : "occasional"}; check whether the same holder and lanes repeat below.`
        : `Plan Operator counters: smoke off the long sightlines, use flashes/recon before peeking, and consider a double-peek or utility-forced reposition.`,
      evidence: [op.buyRate, ...(holder ? [evidence(holder.rounds, op.roundsWithOp, "Operator rounds")] : [])],
      score: tendencyScore(Math.min(1, share * 2), op.roundsWithOp),
    });
    for (const w of op.windows) {
      if (!w.topZone || w.roundsWithSample < 3) continue;
      out.push({
        id: `operator-${w.window}`,
        kind: "operator",
        title: `Operator setup ${w.label}: ${w.topZone.name}`,
        detail: `The Operator holder is in the ${w.topZone.name} zone in ${w.topZone.rounds} of ${w.roundsWithSample} Operator rounds sampled in the ${w.label} window.`,
        response: selfScout
          ? `Self-scout: repeated ${w.label} positioning (${w.topZone.name}) is readable; mix in an off-angle.`
          : `At ${w.label}, avoid dry-peeking the ${w.topZone.name} angle; smoke or flash it, or take map control from the opposite side.`,
        evidence: [evidence(w.topZone.rounds, w.roundsWithSample, `Operator rounds (${w.label})`)],
        score: tendencyScore(w.topZone.rounds / Math.max(1, w.roundsWithSample), w.roundsWithSample),
      });
    }
  }

  // 4. Tempo: first blood
  const fb = rows.filter((r) => r[R.firstBlood]).length;
  if (n >= 6) {
    const rate = fb / n;
    out.push({
      id: "first-blood",
      kind: "tempo",
      title: `Opening duel win rate ${Math.round(rate * 100)}%`,
      detail: `${them === "we" ? "We" : "They"} got the first kill in ${fb} of ${n} rounds.`,
      response: selfScout
        ? rate < 0.5 ? "Self-scout: opening duels are a weakness; review first-contact positions." : "Self-scout: opening duels are a strength; keep the setups that create them."
        : rate >= 0.55
          ? "They win early duels often: avoid isolated first contacts, trade with a partner, and use utility before peeking."
          : "They do not dominate opening duels: contest early map control with coordinated peeks.",
      evidence: [evidence(fb, n, "rounds with first blood")],
      score: tendencyScore(Math.abs(rate - 0.5) * 2, n) * 0.7,
    });
  }

  // 5. Results by side
  const wins = rows.filter((r) => r[R.won]).length;
  out.push({
    id: "round-win",
    kind: "results",
    title: `Round win rate ${Math.round((100 * wins) / n)}%`,
    detail: `${wins} of ${n} rounds won in the current filter.`,
    response: selfScout ? "Self-scout baseline for this map/side." : "Baseline strength in this filter; weigh the tendencies above against it.",
    evidence: [evidence(wins, n, "rounds won")],
    score: 0.05,
  });

  return out.sort((a, b2) => b2.score - a.score);
}
