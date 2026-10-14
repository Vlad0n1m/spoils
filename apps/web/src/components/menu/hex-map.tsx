"use client";

/**
 * The world map (HW §12.2): an SVG of up to 30 flat-top hexes — the same shape as a tile's playable zone,
 * so a side of a hex here is the edge of the tile with the same gates. Tier colour, wipe timer (1 s),
 * load dots, the event chip with its timer or `left` bar, the boss, the `You` pin, party initials, the
 * guildmates badge; ≤ 5 min to the wipe — a red frame (still under prefers-reduced-motion); a T1 whose
 * entry closed is hatched; a sealed tile is grey. The Camp in the middle is not a tile. Gates are strokes
 * on the shared sides, `rim` sides have none. Lobby panel, world card preview and the raid's World tab
 * all draw this one component from the world-map.ts view model.
 */
import { memo, useMemo } from "react";
import clsx from "clsx";
import { hexLayout, type HexLayout } from "@extract/shared";
import { HEX_SVG_SCALE, hexPolygon, hexStrokes, hexViewBox, type HexEventIcon, type HexTileView } from "@/lib/lobby/world-map";

/** Event art (branch wp-art, art/hex/raw → public/sprites/hex, black keyed out). */
const EVENT_ART: Partial<Record<HexEventIcon, string>> = {
  oil: "/sprites/hex/event-oil.webp",
  water: "/sprites/hex/event-water.webp",
  convoy: "/sprites/hex/event-convoy.webp",
};
// TODO(art): event-scrap, event-electronics (crash), event-gold (vault), event-serum (lab), event-boss are
// pending in art/prompts-pending.md (wp-art MANIFEST); until they land these kinds draw the vector chips below.
const EVENT_GLYPH: Record<HexEventIcon, { fill: string; glyph: string }> = {
  oil: { fill: "#c2410c", glyph: "M-5 4 L0 -6 L5 4 Z" },
  water: { fill: "#0284c7", glyph: "M0 -6 C4 -1 5 2 0 6 C-5 2 -4 -1 0 -6 Z" },
  convoy: { fill: "#4d7c0f", glyph: "M-6 -3 H3 V3 H-6 Z M3 -1 H6 V3 H3 Z" },
  scrap: { fill: "#78716c", glyph: "M-6 3 L-2 -5 L1 0 L4 -4 L6 3 Z" },
  crash: { fill: "#1d4ed8", glyph: "M-6 -2 H-2 V2 H-6 Z M2 -2 H6 V2 H2 Z M-2 -1 H2 V1 H-2 Z" },
  vault: { fill: "#a16207", glyph: "M-6 1 H6 V5 H-6 Z M-4 -3 H4 V1 H-4 Z" },
  lab: { fill: "#65a30d", glyph: "M-2 -6 H2 V-1 L5 5 H-5 L-2 -1 Z" },
  other: { fill: "#52525b", glyph: "M-1 -6 H1 V2 H-1 Z M-1 4 H1 V6 H-1 Z" },
};

const LIME = "#ccff00";
const SEALED_FILL = "#1b1f27";
const SEALED_STROKE = "#323845";

export interface HexMapProps {
  views: readonly HexTileView[];
  /** Fit the frame to the open tiles (lobby) instead of the whole layout. */
  fitOpen?: boolean;
  layoutId?: string;
  selected?: string | null;
  onSelect?: (key: string) => void;
  /** World card preview: no labels, no focus stops. */
  compact?: boolean;
  className?: string;
  label?: string;
}

function EventChip({ v, x, y, compact }: { v: HexTileView; x: number; y: number; compact: boolean }) {
  const e = v.events.find((x) => x.state !== "done") ?? v.events[0];
  if (!e) return null;
  const art = EVENT_ART[e.icon];
  const g = EVENT_GLYPH[e.icon];
  const size = compact ? 44 : 38;
  return (
    <g transform={`translate(${x} ${y})`} opacity={e.state === "done" ? 0.45 : 1}>
      {art ? (
        <image href={art} x={-size / 2} y={-size / 2} width={size} height={size} />
      ) : (
        <g>
          <circle r={size / 2.6} fill={g.fill} stroke="#000" strokeWidth={2} />
          <path d={g.glyph} fill="#fff" transform="scale(1.3)" />
        </g>
      )}
      {!compact && e.state === "planned" && (
        <text y={size / 2 + 9} textAnchor="middle" className="fill-white font-body font-extrabold tabular-nums" fontSize={11} stroke="#000" strokeWidth={3} paintOrder="stroke">
          {e.timer}
        </text>
      )}
      {!compact && e.state === "active" && e.left !== null && (
        <g transform={`translate(${-size / 2} ${size / 2 + 3})`}>
          <rect width={size} height={5} rx={2.5} fill="#000" opacity={0.7} />
          <rect width={(size * e.left) / 5} height={5} rx={2.5} fill={LIME} />
        </g>
      )}
    </g>
  );
}

function BossMark({ x, y, alive }: { x: number; y: number; alive: boolean }) {
  return (
    <g transform={`translate(${x} ${y})`} opacity={alive ? 1 : 0.4}>
      <circle r={9} fill={alive ? "#7f1d1d" : "#3f3f46"} stroke="#000" strokeWidth={2} />
      <path d="M-5 -1 C-5 -6 5 -6 5 -1 L4 3 H-4 Z" fill="#f5f5f4" />
      <circle cx={-2} cy={-1} r={1.3} fill={alive ? "#ef4444" : "#000"} />
      <circle cx={2} cy={-1} r={1.3} fill={alive ? "#ef4444" : "#000"} />
    </g>
  );
}

const Tile = memo(function Tile({ v, selected, onSelect, compact }: { v: HexTileView; selected: boolean; onSelect?: (k: string) => void; compact: boolean }) {
  const { x, y } = v.centre;
  const interactive = Boolean(onSelect) && !compact;
  const fill = v.open ? v.color : SEALED_FILL;
  const stroke = v.open ? v.color : SEALED_STROKE;
  const aria = v.open
    ? `${v.name}, ${v.tierLabel}, wipe in ${v.timer}, ${v.loadWord}${v.events[0] ? `, ${v.events[0].label}` : ""}${v.you ? ", your raider is here" : ""}`
    : `${v.name}, ${v.tierLabel}, ${v.plate ?? "sealed"}`;
  return (
    <g
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-label={interactive ? aria : undefined}
      aria-pressed={interactive ? selected : undefined}
      data-hex={v.key}
      className={clsx(interactive && "cursor-pointer outline-none [&:focus-visible>polygon.hex-face]:stroke-white")}
      onClick={interactive ? () => onSelect!(v.key) : undefined}
      onKeyDown={
        interactive
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect!(v.key);
              }
            }
          : undefined
      }
    >
      <polygon
        className="hex-face"
        points={v.points}
        fill={fill}
        fillOpacity={v.open ? (compact ? (selected ? 0.85 : 0.5) : selected ? 0.42 : 0.24) : 1}
        stroke={stroke}
        strokeOpacity={v.open ? 0.95 : 1}
        strokeWidth={2.5}
        strokeLinejoin="round"
      />
      {v.hatched && <polygon points={v.points} fill="url(#hex-hatch)" pointerEvents="none" />}
      {!compact && (
        <text x={x} y={y - 50} textAnchor="middle" fontSize={15} className="font-body font-black" fill={v.open ? v.color : "#6b7280"} stroke="#000" strokeWidth={3} paintOrder="stroke">
          {v.tierLabel}
        </text>
      )}
      {!compact && (
        <text x={x} y={y - 32} textAnchor="middle" fontSize={13} className="font-body font-bold" fill={v.open ? "#fff" : "#9ca3af"} fillOpacity={0.88} stroke="#000" strokeWidth={3} paintOrder="stroke">
          {v.name}
        </text>
      )}
      {v.open && compact && v.wipeSoon && (
        <circle cx={x} cy={y} r={14} fill="#ef4444" stroke="#000" strokeWidth={3} />
      )}
      {compact ? null : v.open ? (
        <text x={x} y={y + 8} textAnchor="middle" fontSize={28} className="font-body font-black tabular-nums" fill={v.wipeSoon ? "#fca5a5" : "#fff"} stroke="#000" strokeWidth={4} paintOrder="stroke">
          {v.timer}
        </text>
      ) : (
        !compact && (
          <text x={x} y={y + 6} textAnchor="middle" fontSize={12} className="font-body font-extrabold uppercase" fill="#6b7280" letterSpacing={1}>
            {v.plate ?? "Sealed"}
          </text>
        )
      )}
      {v.open && !compact && (
        <g transform={`translate(${x - 21} ${y + 20})`}>
          {[0, 1, 2, 3].map((i) => (
            <rect key={i} x={i * 11} width={9} height={6} rx={2} fill={i < v.load ? (v.full ? "#ef4444" : "#fff") : "#000"} fillOpacity={i < v.load ? 0.95 : 0.45} />
          ))}
        </g>
      )}
      {v.open && v.plate && !compact && (
        <text x={x} y={y + 40} textAnchor="middle" fontSize={10} className="font-body font-bold" fill="#fde68a" stroke="#000" strokeWidth={3} paintOrder="stroke">
          {v.plate}
        </text>
      )}
      {v.evacLabel && !v.plate && !compact && (
        <text x={x} y={y + 40} textAnchor="middle" fontSize={10} className="font-body font-extrabold" fill="#fde68a" stroke="#000" strokeWidth={3} paintOrder="stroke">
          {v.evacLabel}
        </text>
      )}
      {v.open && <EventChip v={v} x={x + (compact ? 30 : 46)} y={y + (compact ? -20 : 26)} compact={compact} />}
      {v.boss && !compact && <BossMark x={x - 46} y={y + 26} alive={v.boss.alive} />}
      {v.guild > 0 && !compact && (
        <g transform={`translate(${x + 28} ${y + 52})`}>
          <rect x={-12} y={-9} width={24} height={18} rx={9} fill="#6d28d9" stroke="#000" strokeWidth={2} />
          <text textAnchor="middle" y={4} fontSize={11} className="font-body font-black tabular-nums" fill="#fff">
            {v.guild}
          </text>
        </g>
      )}
      {v.party.length > 0 && !compact && (
        <g transform={`translate(${x - 28 - (v.party.length - 1) * 8} ${y + 52})`}>
          {v.party.map((p, i) => (
            <g key={i} transform={`translate(${i * 16} 0)`}>
              <circle r={8.5} fill="#0ea5e9" stroke="#000" strokeWidth={2} />
              <text textAnchor="middle" y={4} fontSize={10} className="font-body font-black" fill="#fff">
                {p}
              </text>
            </g>
          ))}
        </g>
      )}
      {v.you && (
        <g transform={`translate(${x} ${y - 72})`}>
          <path d="M0 14 L-9 0 A11 11 0 1 1 9 0 Z" fill={LIME} stroke="#000" strokeWidth={2.5} />
          <text textAnchor="middle" y={-2} fontSize={8} className="font-body font-black" fill="#000">
            You
          </text>
        </g>
      )}
    </g>
  );
});

/** The SVG world map. Statics from the layout; `views` from hexTileViews (world-map.ts). */
export function HexMap({ views, layoutId, selected = null, onSelect, compact = false, fitOpen = false, className, label = "World map" }: HexMapProps) {
  const layout: HexLayout = useMemo(() => hexLayout(layoutId), [layoutId]);
  const openSig = views.filter((v) => v.open).map((v) => v.key).join(";");
  const openKeys = useMemo(() => new Set(openSig ? openSig.split(";") : []), [openSig]);
  const vb = useMemo(() => hexViewBox(layout, 12, fitOpen ? openKeys : undefined), [layout, fitOpen, openKeys]);
  const strokes = useMemo(() => hexStrokes(layout, openKeys), [layout, openKeys]);
  const camp = useMemo(() => hexPolygon(0, 0), []);
  return (
    <svg
      viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`}
      className={clsx("block h-full w-full select-none", className)}
      role="group"
      aria-label={label}
      preserveAspectRatio="xMidYMid meet"
    >
      <defs>
        <pattern id="hex-hatch" patternUnits="userSpaceOnUse" width={10} height={10} patternTransform="rotate(45)">
          <rect width={10} height={10} fill="#000" fillOpacity={0.35} />
          <rect width={4} height={10} fill="#fff" fillOpacity={0.12} />
        </pattern>
        <radialGradient id="hex-camp" cx="50%" cy="50%" r="60%">
          <stop offset="0%" stopColor="#3f3a2a" />
          <stop offset="100%" stopColor="#14130e" />
        </radialGradient>
      </defs>
      {/* The Camp: the lobby, not a tile, no room. */}
      <polygon points={camp} fill="url(#hex-camp)" stroke="#57534e" strokeWidth={2.5} strokeDasharray="10 6" />
      {!compact && (
        <text x={0} y={4} textAnchor="middle" fontSize={18} className="font-body font-black uppercase" fill="#d6d3d1" letterSpacing={2}>
          Camp
        </text>
      )}
      {views.map((v) => (
        <Tile key={v.key} v={v} selected={selected === v.key} onSelect={onSelect} compact={compact} />
      ))}
      {/* Frames over every face (a neighbour drawn later would cover half of them): ≤ 5 min to the wipe — red
          (the pulse stops under prefers-reduced-motion, the frame stays); the selected tile — white. */}
      {views
        .filter((v) => v.wipeSoon)
        .map((v) => (
          <polygon key={`w${v.key}`} points={v.points} fill="none" stroke="#ef4444" strokeWidth={6} strokeLinejoin="round" pointerEvents="none" className="motion-safe:animate-pulse" />
        ))}
      {selected &&
        views
          .filter((v) => v.key === selected)
          .map((v) => <polygon key={`s${v.key}`} points={v.points} fill="none" stroke="#fff" strokeWidth={compact ? 8 : 6} strokeLinejoin="round" pointerEvents="none" />)}
      {/* Gates: a door on the shared side; Lobby Road: the T1 side facing the Camp. */}
      {strokes.home.map((h) => (
        <line key={`h${h.key}`} x1={h.from.x} y1={h.from.y} x2={h.to.x} y2={h.to.y} stroke="#e7e5e4" strokeOpacity={0.55} strokeWidth={3} strokeDasharray="4 6" pointerEvents="none" />
      ))}
      {strokes.gates.map((g) => (
        <line
          key={`${g.a}|${g.b}`}
          x1={g.from.x}
          y1={g.from.y}
          x2={g.to.x}
          y2={g.to.y}
          stroke={g.live ? LIME : "#4b5563"}
          strokeWidth={g.live ? 7 : 4}
          strokeLinecap="round"
          pointerEvents="none"
        />
      ))}
    </svg>
  );
}

/** World px per SVG unit (tests, the raid World tab's pin of the player's position). */
export const HEX_MAP_PX_PER_UNIT = 1 / HEX_SVG_SCALE;
