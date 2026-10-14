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
import { memo, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import type { HexLayout } from "@extract/shared";
import { HEX_SVG_SCALE, hexFocusKeys, layoutFor, hexPolygon, hexStrokes, hexViewBox, type HexEventIcon, type HexTileView } from "@/lib/lobby/world-map";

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

/**
 * The event icon with its timer or `left` bar on its foot. Placed in the hex's right corner beside the wipe
 * timer: the timer and the bar stay inside the hex and clear the load dots, the `Evac` line and the
 * guildmates badge below.
 */
function EventChip({ v, x, y, compact, k }: { v: HexTileView; x: number; y: number; compact: boolean; k: number }) {
  const e = v.events.find((x) => x.state !== "done") ?? v.events[0];
  if (!e) return null;
  const art = EVENT_ART[e.icon];
  const g = EVENT_GLYPH[e.icon];
  const size = compact ? 44 : 30;
  return (
    <g transform={`translate(${x} ${y})`} opacity={e.state === "done" ? 0.45 : 1}>
      {art ? (
        <image href={art} x={-size / 2} y={-size / 2} width={size} height={size} />
      ) : (
        <g>
          <circle r={size / 2.6} fill={g.fill} stroke="#000" strokeWidth={2} />
          <path d={g.glyph} fill="#fff" transform={`scale(${size / 29})`} />
        </g>
      )}
      {/* The timer is a pill over the icon's foot (the hex narrows toward its corners: a line under the icon
          would leave it); the `left` bar sits there too. */}
      {!compact && e.state === "planned" && e.timer && (
        <g transform={`translate(0 ${size / 2 - 1})`}>
          <rect x={-(e.timer.length * 0.6 * 10 * k + 6) / 2} y={-6 * k - 1} width={e.timer.length * 0.6 * 10 * k + 6} height={12 * k + 2} rx={6 * k} fill="#000" opacity={0.78} />
          <text y={3.6 * k} textAnchor="middle" className="fill-white font-body font-extrabold tabular-nums" fontSize={10 * k}>
            {e.timer}
          </text>
        </g>
      )}
      {!compact && e.state === "active" && e.left !== null && (
        <g transform={`translate(${-size / 2} ${size / 2 - 3})`}>
          <rect width={size} height={5} rx={2.5} fill="#000" opacity={0.8} />
          <rect width={(size * e.left) / 5} height={5} rx={2.5} fill={LIME} />
        </g>
      )}
    </g>
  );
}

/** A hex name over one line, or two when it would leave the hex at this text scale (`Northgate / Fields`). */
function nameLines(name: string, k: number): string[] {
  if (k <= 1.15 || name.length <= 11) return [name];
  const i = name.lastIndexOf(" ");
  return i > 0 ? [name.slice(0, i), name.slice(i + 1)] : [name];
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

const Tile = memo(function Tile({ v, selected, onSelect, compact, k }: { v: HexTileView; selected: boolean; onSelect?: (k: string) => void; compact: boolean; k: number }) {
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
        <text x={x} y={y - 50} textAnchor="middle" fontSize={15 * Math.min(k, 1.3)} className="font-body font-black" fill={v.open ? v.color : "#6b7280"} stroke="#000" strokeWidth={3} paintOrder="stroke">
          {v.tierLabel}
        </text>
      )}
      {!compact &&
        (() => {
          const lines = nameLines(v.name, k);
          const fs = (lines.length > 1 ? 11.5 : 13) * k;
          const y0 = lines.length > 1 ? y - 34 : y - 30;
          return (
            <text x={x} y={y0} textAnchor="middle" fontSize={fs} className="font-body font-bold" fill={v.open ? "#fff" : "#9ca3af"} fillOpacity={0.9} stroke="#000" strokeWidth={3} paintOrder="stroke">
              {lines.map((l, i) => (
                <tspan key={i} x={x} dy={i === 0 ? 0 : fs * 1.05}>
                  {l}
                </tspan>
              ))}
            </text>
          );
        })()}
      {v.open && compact && v.wipeSoon && (
        <circle cx={x} cy={y} r={14} fill="#ef4444" stroke="#000" strokeWidth={3} />
      )}
      {compact ? null : v.open ? (
        <text x={x} y={y + 8} textAnchor="middle" fontSize={28} className="font-body font-black tabular-nums" fill={v.wipeSoon ? "#fca5a5" : "#fff"} stroke="#000" strokeWidth={4} paintOrder="stroke">
          {v.timer}
        </text>
      ) : (
        !compact && (
          <text x={x} y={y + 10} textAnchor="middle" fontSize={12 * k} className="font-body font-extrabold uppercase" fill="#6b7280" letterSpacing={1}>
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
        <text x={x} y={y + 40} textAnchor="middle" fontSize={10.5 * k} className="font-body font-bold" fill="#fde68a" stroke="#000" strokeWidth={3} paintOrder="stroke">
          {v.plate}
        </text>
      )}
      {v.evacLabel && !v.plate && !compact && (
        <text x={x} y={y + 40} textAnchor="middle" fontSize={10.5 * k} className="font-body font-extrabold" fill="#fde68a" stroke="#000" strokeWidth={3} paintOrder="stroke">
          {v.evacLabel}
        </text>
      )}
      {/* Beside the wipe timer, inside the hex (half-width ≥ 69 units down to the chip's timer). */}
      {v.open && <EventChip v={v} x={x + (compact ? 30 : 56)} y={y + (compact ? -20 : -6)} compact={compact} k={k} />}
      {v.boss && !compact && <BossMark x={x - 56} y={y - 6} alive={v.boss.alive} />}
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

/** Smallest readable name on the map, CSS px: below it the text scales up (k, up to MAX_K). */
const MIN_NAME_PX = 10.5;
/**
 * Names this small at the fitted scale mean a frame far too short for the map (a phone held sideways: ~5 px):
 * it fills the frame's width and scrolls instead. A desktop frame (~10 px fitted) only scales its text.
 */
const SCROLL_BELOW_PX = 8;
/** Name font, SVG units at k = 1. */
const NAME_UNITS = 13;
/** Text scale cap (two-line names still fit the hex at this size). */
const MAX_K = 1.45;

/** The frame's CSS size (ResizeObserver; 0 × 0 before the first layout and on the server). */
function useFrame(ref: React.RefObject<HTMLDivElement | null>): { w: number; h: number } {
  const [box, setBox] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const read = () => setBox((b) => (b.w === el.clientWidth && b.h === el.clientHeight ? b : { w: el.clientWidth, h: el.clientHeight }));
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return box;
}

/**
 * The SVG world map. Statics from the layout; `views` from hexTileViews (world-map.ts). Fitted (`fitOpen`), it
 * draws the open tiles and the sealed ones touching them, all whole (hexFocusKeys). In a frame too short for
 * readable names — a phone held sideways — the map fills the frame's width and scrolls vertically, starting at
 * the selected tile, and its text grows to MIN_NAME_PX (long names on two lines).
 */
export function HexMap(props: HexMapProps) {
  // A world on a layout this build does not have (a shell older than the server): the map says so instead of
  // throwing in render and taking the lobby down; PLAY reads `Update required` (world-map.ts shellOutdated).
  const layout = useMemo(() => layoutFor(props.layoutId), [props.layoutId]);
  if (!layout) {
    return (
      <div role="status" className={clsx("grid h-full w-full place-items-center p-2 text-center font-body text-xs font-bold text-amber-200", props.className)}>
        Update required — reload the game to see this world
      </div>
    );
  }
  return <HexMapBody {...props} layout={layout} />;
}

function HexMapBody({ views, layout, selected = null, onSelect, compact = false, fitOpen = false, className, label = "World map" }: HexMapProps & { layout: HexLayout }) {
  const openSig = views.filter((v) => v.open).map((v) => v.key).join(";");
  const openKeys = useMemo(() => new Set(openSig ? openSig.split(";") : []), [openSig]);
  const focus = useMemo(() => (fitOpen && openKeys.size > 0 ? hexFocusKeys(layout, openKeys) : null), [fitOpen, layout, openKeys]);
  const vb = useMemo(() => hexViewBox(layout, 12, focus ?? undefined), [layout, focus]);
  const strokes = useMemo(() => {
    const all = hexStrokes(layout, openKeys);
    if (!focus) return all;
    return { gates: all.gates.filter((g) => focus.has(g.a) && focus.has(g.b)), home: all.home.filter((h) => focus.has(h.key)) };
  }, [layout, openKeys, focus]);
  const shown = useMemo(() => (focus ? views.filter((v) => focus.has(v.key)) : views), [views, focus]);
  const camp = useMemo(() => hexPolygon(0, 0), []);

  const frameRef = useRef<HTMLDivElement>(null);
  const frame = useFrame(frameRef);
  const meet = frame.w > 0 && frame.h > 0 ? Math.min(frame.w / vb.w, frame.h / vb.h) : 0;
  const widthFit = frame.w > 0 ? frame.w / vb.w : 0;
  // Names under SCROLL_BELOW_PX at the fitted scale: fill the width and scroll when that gains ≥ 15 %.
  const scroll = !compact && meet > 0 && meet * NAME_UNITS < SCROLL_BELOW_PX && widthFit > meet * 1.15;
  const scale = scroll ? widthFit : meet;
  const k = compact || scale <= 0 ? 1 : Math.max(1, Math.min(MAX_K, MIN_NAME_PX / (NAME_UNITS * scale)));

  // Scrolling: start at the selected tile (or the Camp), once per layout of the frame.
  const centred = useRef<string | null>(null);
  useEffect(() => {
    const el = frameRef.current;
    if (!scroll || !el) return;
    const sig = `${frame.w}x${frame.h}`;
    if (centred.current === sig) return;
    centred.current = sig;
    const v = selected ? views.find((x) => x.key === selected) : undefined;
    const cy = ((v?.centre.y ?? 0) - vb.y) * scale;
    el.scrollTop = Math.max(0, cy - el.clientHeight / 2);
  }, [scroll, frame.w, frame.h, selected, views, vb.y, scale]);

  return (
    <div
      ref={frameRef}
      className={clsx(
        "h-full w-full",
        scroll && "overflow-y-auto overscroll-contain [mask-image:linear-gradient(to_bottom,transparent,#000_14px,#000_calc(100%-14px),transparent)]",
        className,
      )}
    >
      <svg
        viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`}
        className={clsx("block select-none", !scroll && "h-full w-full")}
        style={scroll ? { width: "100%", height: Math.round(vb.h * scale) } : undefined}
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
          <text x={0} y={4} textAnchor="middle" fontSize={18 * Math.min(k, 1.2)} className="font-body font-black uppercase" fill="#d6d3d1" letterSpacing={2}>
            Camp
          </text>
        )}
        {shown.map((v) => (
          <Tile key={v.key} v={v} selected={selected === v.key} onSelect={onSelect} compact={compact} k={k} />
        ))}
        {/* Frames over every face (a neighbour drawn later would cover half of them): ≤ 5 min to the wipe — red
            (the pulse stops under prefers-reduced-motion, the frame stays); the selected tile — white. */}
        {shown
          .filter((v) => v.wipeSoon)
          .map((v) => (
            <polygon key={`w${v.key}`} points={v.points} fill="none" stroke="#ef4444" strokeWidth={6} strokeLinejoin="round" pointerEvents="none" className="motion-safe:animate-pulse" />
          ))}
        {selected &&
          shown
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
    </div>
  );
}

/** World px per SVG unit (tests, the raid World tab's pin of the player's position). */
export const HEX_MAP_PX_PER_UNIT = 1 / HEX_SVG_SCALE;
