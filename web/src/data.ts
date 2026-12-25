// Types + loading for the aggregated JSON produced by pipeline/build_aggregates.py.

export interface TeamInfo {
  id: string;
  name: string;
  index: number;
  circuit: string;
  isCloud9: boolean;
  series: number;
  games: number;
  rounds: number;
  maps: string[];
}

export interface IndexJson {
  schemaVersion: number;
  generatedAt: string;
  counts: Record<string, number>;
  teams: TeamInfo[];
  cloud9: { id: string; name: string }[];
  maps: { name: string; bounds: unknown }[];
  patches: string[];
  tournaments: string[];
  notes: string[];
}

export interface Briefs {
  schemaVersion: number;
  dicts: {
    teams: string[];
    teamNames: string[];
    players: string[];
    playerNames?: string[];
    agents: string[];
    abilities: string[];
    maps: string[];
    patches: string[];
    tournaments: string[];
    games: string[];
  };
  categories: string[];
  rounds: number[][];
  casts: number[][];
  operator: number[][];
  notes: string[];
}

// Column offsets (must match pipeline ROUND_COLS / CAST_COLS / OP_COLS)
export const R = {
  team: 0, opponent: 1, game: 2, round: 3, map: 4, side: 5, patch: 6, tournament: 7,
  won: 8, opBought: 9, opHolder: 10, opAgent: 11, firstBlood: 12, planted: 13, pistol: 14,
} as const;
export const C = {
  team: 0, game: 1, round: 2, map: 3, side: 4, patch: 5, tournament: 6, player: 7, agent: 8,
  ability: 9, category: 10, x: 11, y: 12, aimX: 13, aimY: 14, phase: 15, elapsed: 16, source: 17,
} as const;
export const O = {
  team: 0, game: 1, round: 2, map: 3, side: 4, patch: 5, tournament: 6, player: 7, agent: 8,
  window: 9, x: 10, y: 11, elapsed: 12,
} as const;

export const SIDE_DEF = 0;
export const SIDE_ATK = 1;

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`Failed to load ${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

export const loadIndex = () => getJson<IndexJson>("./data/index.json");
// Per-team slice (same shape as briefs.json, restricted to one team). briefs.json itself is not shipped.
export const loadTeam = (teamId: string) => getJson<Briefs>(`./data/teams/${encodeURIComponent(teamId)}.json`);

export function displayTeam(name: string): string {
  // GRID disambiguation suffixes such as "MIBR (1)" / "LOUD (1)"
  return name.replace(/\s\(\d+\)$/, "");
}

export function titleCase(s: string): string {
  return s.replace(/(^|[\s-])([a-z])/g, (_m, p, c) => p + c.toUpperCase());
}
