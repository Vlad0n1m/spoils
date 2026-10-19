"use client";

/**
 * The world map (HW §12.2): an SVG of up to 30 flat-top hexes — the same shape as a tile's playable zone,
 * so a side of a hex here is the edge of the tile with the same gates. An open tile: its tier's plate (art,
 * lib/hex-art.ts) under a scrim with the tier-coloured edge — the card preview keeps flat tier fills, so the lobby
 * loads no plate until a full map opens (its event icons are the same art, ~6 KB a kind), and a full map loads only
 * the plates of tiers with an open tile — wipe timer (1 s),
 * load dots, the event chip with its timer or `left` bar, the boss, the `You` pin, party initials, the
 * guildmates badge; ≤ 5 min to the wipe — a red frame (still under prefers-reduced-motion); a T1 whose
 * entry closed is hatched; a sealed tile is grey (a flat face, no plate). The Camp in the middle is not a tile. Gates are strokes
 * on the shared sides, `rim` sides have none. Lobby panel, world card preview and the raid's World tab
 * all draw this one component from the world-map.ts view model.
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import type { HexLayout } from "@extract/shared";
import { BOSS_ART, CAMP_PLATE, EVENT_ART, HEX_PLATE, SEALED_HEX } from "@/lib/hex-art";
import { HEX_SVG_SCALE, hexFocusKeys, layoutFor, hexPolygon, hexStrokes, hexViewBox, type HexTileView } from "@/lib/lobby/world-map";

/** An event the map has no art for (a kind newer than this build): a grey chip with a mark. */
const OTHER_GLYPH = { fill: "#52525b", glyph: "M-1 -6 H1 V2 H-1 Z M-1 4 H1 V6 H-1 Z" };
const TIERS = [1, 2, 3, 4] as const;
/** Plate pattern ids (identical defs in every full map on the page, so a duplicate id resolves the same). */
const plateId = (t: (typeof TIERS)[number] | "camp") => (t === "camp" ? "hex-plate-camp" : `hex-plate-t${t}`);
/** The scrim over an open tile's plate: the timer and names stay readable on the art; the selected tile shows more
 *  of it. A sealed tile draws no plate (HW §12.2: grey). */
const SCRIM = { open: 0.34, selected: 0.12 } as const;

const LIME = "#ccff00";
const SEALED_FILL = SEALED_HEX.fill;
const SEALED_STROKE = SEALED_HEX.stroke;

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

/** The event a hex shows: the first not done, else the first. */
const chipEvent = (v: HexTileView) => v.events.find((x) => x.state !== "done") ?? v.events[0];
const chipSize = (compact: boolean) => (compact ? 44 : 34);

/**
 * The event icon with its `left` bar on its foot (the planned event's countdown is EventTimer, drawn by the tile
 * every second). Placed in the hex's right corner beside the wipe timer: the timer and the bar stay inside the hex
 * and clear the load dots, the `Evac` line and the guildmates badge below.
 */
function EventChip({ v, x, y, compact }: { v: HexTileView; x: number; y: number; compact: boolean }) {
  const e = chipEvent(v);
  if (!e) return null;
  const art = e.icon === "other" ? undefined : EVENT_ART[e.icon];
  const g = OTHER_GLYPH;
  const size = chipSize(compact);
  return (
    <g transform={`translate(${x} ${y})`} opacity={e.state === "done" ? 0.45 : 1}>
      {art ? (
        <>
          {/* A dark disc under the icon: the art's sand foot would melt into the plate. */}
          <circle r={size / 2 - 1} fill="#05070a" fillOpacity={0.62} stroke="#000" strokeWidth={1.5} />
          <image href={art} x={-size / 2} y={-size / 2} width={size} height={size} />
        </>
      ) : (
        <g>
          <circle r={size / 2.6} fill={g.fill} stroke="#000" strokeWidth={2} />
          <path d={g.glyph} fill="#fff" transform={`scale(${size / 29})`} />
        </g>
      )}
      {/* The `left` bar sits on the icon's foot, where a planned event's countdown pill goes (EventTimer). */}
      {!compact && e.state === "active" && e.left !== null && (
        <g transform={`translate(${-size / 2} ${size / 2 - 3})`}>
          <rect width={size} height={5} rx={2.5} fill="#000" opacity={0.8} />
          <rect width={(size * e.left) / 5} height={5} rx={2.5} fill={LIME} />
        </g>
      )}
    </g>
  );
}

/** A planned event's countdown: a pill over the icon's foot (the hex narrows toward its corners: a line under the
 *  icon would leave it). Ticks every second, so the tile draws it outside its memoised parts. */
function EventTimer({ v, x, y, k }: { v: HexTileView; x: number; y: number; k: number }) {
  const e = chipEvent(v);
  if (!e || e.state !== "planned" || !e.timer) return null;
  const w = e.timer.length * 0.6 * 10 * k + 6;
  return (
    <g transform={`translate(${x} ${y + chipSize(false) / 2 - 1})`} pointerEvents="none">
      <rect x={-w / 2} y={-6 * k - 1} width={w} height={12 * k + 2} rx={6 * k} fill="#000" opacity={0.78} />
      <text y={3.6 * k} textAnchor="middle" className="fill-white font-body font-extrabold tabular-nums" fontSize={10 * k}>
        {e.timer}
      </text>
    </g>
  );
}

/** A hex name over one line, or two when it would leave the hex at this text scale (`Northgate / Fields`). */
function nameLines(name: string, k: number): string[] {
  if (k <= 1.15 || name.length <= 11) return [name];
  const i = name.lastIndexOf(" ");
  return i > 0 ? [name.slice(0, i), name.slice(i + 1)] : [name];
}

/** The tile's boss (art) on a dark disc, a red ring while it lives; dimmed once it is dead this cycle. */
function BossMark({ x, y, alive }: { x: number; y: number; alive: boolean }) {
  const size = 28;
  return (
    <g transform={`translate(${x} ${y})`} opacity={alive ? 1 : 0.4} pointerEvents="none">
      <circle r={size / 2} fill="#05070a" fillOpacity={0.62} stroke={alive ? "#ef4444" : "#000"} strokeWidth={1.5} />
      <image href={BOSS_ART} x={-size / 2} y={-size / 2} width={size} height={size} />
    </g>
  );
}

/**
 * What the face, the edge and the names draw from (TileBack re-renders only when it changes). The names stand at
 * the centre, so it is in too (not only through `points`). hex-map.test.ts renders every field's change and holds
 * both signatures to what the parts draw: a field a part starts to read must join its signature.
 */
export const backSig = (v: HexTileView) =>
  `${v.points}|${v.centre.x},${v.centre.y}|${v.open}|${v.color}|${v.tier}|${v.hatched}|${v.tierLabel}|${v.name}|${v.plate}|${v.wipeSoon}`;
/** What the load, the labels, the event icon, the boss and the people draw from (TileFront). */
export function frontSig(v: HexTileView): string {
  const e = chipEvent(v);
  return `${v.open}|${v.load}|${v.full}|${v.plate}|${v.evacLabel}|${e ? `${e.icon}/${e.state}/${e.left}` : ""}|${v.boss ? `${v.boss.name}/${v.boss.alive}` : ""}|${v.guild}|${v.party.join(",")}|${v.you}|${v.centre.x},${v.centre.y}`;
}

interface PartProps {
  v: HexTileView;
  selected: boolean;
  compact: boolean;
  k: number;
}

/** The face (plate, scrim, edge; sealed grey), the hatch, the tier and the name — static between polls. */
export const TileBack = memo(
  function TileBack({ v, selected, compact, k }: PartProps) {
    const { x, y } = v.centre;
    const fill = v.open ? v.color : SEALED_FILL;
    const stroke = v.open ? v.color : SEALED_STROKE;
    return (
      <>
        {compact ? (
          <polygon
            className="hex-face hex-edge"
            points={v.points}
            fill={fill}
            fillOpacity={v.open ? (selected ? 0.85 : 0.5) : 1}
            stroke={stroke}
            strokeOpacity={v.open ? 0.95 : 1}
            strokeWidth={2.5}
            strokeLinejoin="round"
          />
        ) : v.open ? (
          <>
            {/* The flat tier fill shows until the plate has loaded. */}
            <polygon className="hex-face" points={v.points} fill={fill} fillOpacity={0.24} />
            <polygon points={v.points} fill={`url(#${plateId(v.tier)})`} pointerEvents="none" />
            <polygon
              className="hex-edge"
              points={v.points}
              fill="#05070a"
              fillOpacity={selected ? SCRIM.selected : SCRIM.open}
              stroke={stroke}
              strokeOpacity={0.95}
              strokeWidth={2.5}
              strokeLinejoin="round"
            />
          </>
        ) : (
          // Sealed: grey, as before the art (HW §12.2) — the tile sheet's thumbnail of it is the same flat grey hex.
          <polygon className="hex-face hex-edge" points={v.points} fill={SEALED_FILL} stroke={stroke} strokeWidth={2.5} strokeLinejoin="round" />
        )}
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
        {v.open && compact && v.wipeSoon && <circle cx={x} cy={y} r={14} fill="#ef4444" stroke="#000" strokeWidth={3} />}
      </>
    );
  },
  (a, b) => a.selected === b.selected && a.compact === b.compact && a.k === b.k && backSig(a.v) === backSig(b.v),
);

/** The load dots, the plate / `Evac` line, the event icon, the boss, the guildmates, the party and `You`. */
export const TileFront = memo(
  function TileFront({ v, compact, k }: Omit<PartProps, "selected">) {
    const { x, y } = v.centre;
    return (
      <>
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
        {v.open && <EventChip v={v} x={x + (compact ? 30 : 56)} y={y + (compact ? -20 : -6)} compact={compact} />}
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
      </>
    );
  },
  (a, b) => a.compact === b.compact && a.k === b.k && frontSig(a.v) === frontSig(b.v),
);

/**
 * One hex. Its views come anew every second (the wipe timers), so the tile itself re-renders every second — but
 * only its group, the wipe timer and a planned event's countdown: the face and names (TileBack) and the rest
 * (TileFront) are memoised on what they draw, so a tick re-renders a few text nodes per hex instead of the whole
 * map (ART-finish: the open World panel's once-a-second render on a 6×-slowed phone, docs/HEX_WORLD_PLAN.md).
 * Paint order as before: face, names, timer, dots and labels, event, boss, people; the countdown pill last (it
 * overlaps none of those).
 */
const Tile = memo(function Tile({ v, selected, onSelect, compact, k }: { v: HexTileView; selected: boolean; onSelect?: (k: string) => void; compact: boolean; k: number }) {
  const { x, y } = v.centre;
  const interactive = Boolean(onSelect) && !compact;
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
      data-sealed={v.open ? undefined : ""}
      className={clsx(interactive && "cursor-pointer outline-none [&:focus-visible>polygon.hex-edge]:stroke-white")}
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
      <TileBack v={v} selected={selected} compact={compact} k={k} />
      {compact ? null : v.open ? (
        <text x={x} y={y + 8} textAnchor="middle" fontSize={28} className="font-body font-black tabular-nums" fill={v.wipeSoon ? "#fca5a5" : "#fff"} stroke="#000" strokeWidth={4} paintOrder="stroke">
          {v.timer}
        </text>
      ) : (
        <text x={x} y={y + 10} textAnchor="middle" fontSize={12 * k} className="font-body font-extrabold uppercase" fill="#6b7280" letterSpacing={1}>
          {v.plate ?? "Sealed"}
        </text>
      )}
      <TileFront v={v} compact={compact} k={k} />
      {v.open && !compact && <EventTimer v={v} x={x + 56} y={y - 6} k={k} />}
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
  const plateSig = TIERS.filter((t) => shown.some((v) => v.open && v.tier === t)).join("");
  const plateTiers = useMemo(() => new Set(plateSig.split("").map(Number)), [plateSig]);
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
          {/* Plates stretched over each hex's bounding box (the art is warped to a regular hexagon's box); only the
              tiers with an open tile on this map, so a sealed tier costs no download. */}
          {!compact &&
            [...TIERS.filter((t) => plateTiers.has(t)), "camp" as const].map((t) => (
              <pattern key={t} id={plateId(t)} patternContentUnits="objectBoundingBox" width={1} height={1}>
                <image href={t === "camp" ? CAMP_PLATE : HEX_PLATE[t]} width={1} height={1} preserveAspectRatio="none" />
              </pattern>
            ))}
        </defs>
        {/* The Camp: the lobby, not a tile, no room. */}
        <polygon points={camp} fill="url(#hex-camp)" stroke="#57534e" strokeWidth={2.5} strokeDasharray="10 6" />
        {!compact && (
          <>
            <polygon points={camp} fill={`url(#${plateId("camp")})`} pointerEvents="none" />
            <polygon points={camp} fill="#05070a" fillOpacity={SCRIM.open} stroke="#a8a29e" strokeWidth={2.5} strokeDasharray="10 6" pointerEvents="none" />
            <text x={0} y={4} textAnchor="middle" fontSize={18 * Math.min(k, 1.2)} className="font-body font-black uppercase" fill="#f5f5f4" stroke="#000" strokeWidth={4} paintOrder="stroke" letterSpacing={2}>
              Camp
            </text>
          </>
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
