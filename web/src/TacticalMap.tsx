import { useMemo } from "react";
import { C, O } from "./data";

export interface MapProps {
  mapName: string;
  casts: number[][];
  opSamples: number[][];
  showHeat: boolean;
  showPoints: boolean;
  showArrows: boolean;
  showOperator: boolean;
  categories: string[];
  abilityName: (i: number) => string;
  playerName: (i: number) => string;
}

export const CAT_COLORS = ["#ffb547", "#4fd1ff", "#b28dff"]; // sentinel, recon, smoke
export const WIN_COLORS = ["#ff4d6d", "#3ddc97"]; // 0-20s, 20-40s

const SIZE = 600;
const HEAT = 30;

export default function TacticalMap(p: MapProps) {
  const heat = useMemo(() => {
    const grid = new Float32Array(HEAT * HEAT);
    let max = 0;
    for (const c of p.casts) {
      const gx = Math.min(HEAT - 1, Math.max(0, Math.floor(c[C.x] * HEAT)));
      const gy = Math.min(HEAT - 1, Math.max(0, Math.floor(c[C.y] * HEAT)));
      // small splat
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const x = gx + dx, y = gy + dy;
          if (x < 0 || y < 0 || x >= HEAT || y >= HEAT) continue;
          const w = dx === 0 && dy === 0 ? 1 : 0.35;
          grid[y * HEAT + x] += w;
          if (grid[y * HEAT + x] > max) max = grid[y * HEAT + x];
        }
    }
    return { grid, max };
  }, [p.casts]);

  const cell = SIZE / HEAT;
  const arrowLen = 16;
  const stride = p.casts.length > 900 ? Math.ceil(p.casts.length / 900) : 1;

  return (
    <svg viewBox={`-4 -4 ${SIZE + 8} ${SIZE + 8}`} className="tactical-map" role="img" aria-label={`Tactical map of ${p.mapName}`}>
      <defs>
        <radialGradient id="heatGrad">
          <stop offset="0%" stopColor="#ff7a1a" stopOpacity="0.85" />
          <stop offset="100%" stopColor="#ff7a1a" stopOpacity="0" />
        </radialGradient>
        <pattern id="gridPat" width={SIZE / 6} height={SIZE / 6} patternUnits="userSpaceOnUse">
          <path d={`M ${SIZE / 6} 0 L 0 0 0 ${SIZE / 6}`} fill="none" stroke="#243049" strokeWidth="1" />
        </pattern>
      </defs>
      <rect x={0} y={0} width={SIZE} height={SIZE} fill="#0d1424" stroke="#2c3a58" />
      <rect x={0} y={0} width={SIZE} height={SIZE} fill="url(#gridPat)" />
      {p.showHeat &&
        Array.from(heat.grid).map((v, i) => {
          if (v <= 0 || heat.max <= 0) return null;
          const t = Math.pow(v / heat.max, 0.6);
          const x = (i % HEAT) * cell + cell / 2;
          const y = Math.floor(i / HEAT) * cell + cell / 2;
          return <circle key={i} cx={x} cy={y} r={cell * (0.9 + t * 0.9)} fill="url(#heatGrad)" opacity={0.25 + 0.7 * t} />;
        })}
      {p.showPoints &&
        p.casts.map((c, i) => {
          if (i % stride !== 0) return null;
          const x = c[C.x] * SIZE;
          const y = c[C.y] * SIZE;
          const col = CAT_COLORS[c[C.category]] ?? "#fff";
          return (
            <g key={`c${i}`}>
              {p.showArrows && (c[C.aimX] !== 0 || c[C.aimY] !== 0) && (
                <line x1={x} y1={y} x2={x + c[C.aimX] * arrowLen} y2={y + c[C.aimY] * arrowLen} stroke={col} strokeWidth={1.2} opacity={0.75} />
              )}
              <circle cx={x} cy={y} r={3} fill={col} stroke="#05080f" strokeWidth={0.6} opacity={c[C.phase] === 0 ? 0.95 : 0.7}>
                <title>{`${p.abilityName(c[C.ability])} · ${p.playerName(c[C.player])} · ${c[C.phase] === 0 ? "buy phase" : `${c[C.elapsed]}s`} · cast position`}</title>
              </circle>
            </g>
          );
        })}
      {p.showOperator &&
        p.opSamples.map((o, i) => (
          <rect
            key={`o${i}`}
            x={o[O.x] * SIZE - 3.5}
            y={o[O.y] * SIZE - 3.5}
            width={7}
            height={7}
            fill={WIN_COLORS[o[O.window]]}
            stroke="#05080f"
            strokeWidth={0.7}
            opacity={0.85}
            transform={`rotate(45 ${o[O.x] * SIZE} ${o[O.y] * SIZE})`}
          >
            <title>{`Operator · ${p.playerName(o[O.player])} · ${o[O.elapsed]}s (${o[O.window] === 0 ? "0–20s" : "20–40s"})`}</title>
          </rect>
        ))}
      <text x={8} y={18} fill="#8ea0c4" fontSize={14} fontWeight={600}>
        {p.mapName.toUpperCase()}
      </text>
      <text x={8} y={SIZE - 8} fill="#5f6f91" fontSize={11}>
        Normalized to GRID map bounds · north = +y in game coords
      </text>
    </svg>
  );
}
