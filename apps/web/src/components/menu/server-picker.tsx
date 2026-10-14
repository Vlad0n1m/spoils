"use client";

/**
 * Server picker (HW §12.5, lobby only): name, region, `412/500` with a bar, `Guild 7 · Friends 2`, status,
 * the `Home` (its hint written under the row, readable on a phone) and `Recommended` badges. Picking posts POST /api/world/server; a refusal
 * reads serverPickErrorLabel. Signed-out viewers may switch which world they look at (the map is public);
 * the server they play on is chosen when they drop. Footer: newServerLabel. No ping in v1.
 */
import { useState } from "react";
import clsx from "clsx";
import { SERVER, newServerLabel, serverPickErrorLabel } from "@extract/shared";
import { useLobby } from "@/lib/lobby/lobby-context";
import { useWorld } from "@/lib/lobby/world-context";
import { worldServerName } from "@/lib/lobby/hex-dto";
import { HOME_SERVER_HINT, serverRows, type ServerRow } from "@/lib/lobby/world-map";

function Badge({ children, tone, title }: { children: React.ReactNode; tone: "home" | "rec" | "pin"; title?: string }) {
  return (
    <span
      title={title}
      className={clsx(
        "rounded-full border-2 border-black px-2 py-px text-[0.625rem] font-black uppercase tracking-wider",
        tone === "home" ? "bg-violet-500 text-white" : tone === "rec" ? "bg-zooa-lime text-black" : "bg-amber-300 text-black",
      )}
    >
      {children}
    </span>
  );
}

function Row({ r, busy, onPick }: { r: ServerRow; busy: boolean; onPick: (id: string) => void }) {
  const tone = r.status === "open" ? "text-zooa-lime" : r.status === "full" ? "text-red-300" : "text-amber-200";
  return (
    <li>
      <button
        type="button"
        disabled={!r.pickable || busy}
        aria-pressed={r.selected}
        onClick={() => onPick(r.id)}
        className={clsx(
          "flex w-full flex-col gap-1.5 rounded-2xl border-[3px] border-black px-3 py-2.5 text-left font-body transition-colors focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70",
          r.selected ? "bg-[#26314d]" : "bg-black/30 hover:bg-white/10",
          !r.pickable && !r.selected && "opacity-55",
        )}
      >
        <span className="flex flex-wrap items-center gap-2">
          <span className="menu-label text-xl leading-none tracking-wide text-white">{r.name}</span>
          <span className="text-xs font-bold text-white/60">{r.region}</span>
          {r.home && (
            <Badge tone="home" title={HOME_SERVER_HINT}>
              Home
            </Badge>
          )}
          {r.recommended && <Badge tone="rec">Recommended</Badge>}
          <span className={clsx("ml-auto text-xs font-extrabold uppercase tracking-wider", tone)}>{r.statusLabel}</span>
        </span>
        <span className="flex items-center gap-2">
          <span className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-black/60">
            <span className={clsx("block h-full rounded-full", r.fill >= SERVER.NEW_AT_FILL ? "bg-red-400" : "bg-white/80")} style={{ width: `${Math.round(r.fill * 100)}%` }} />
          </span>
          <span className="shrink-0 text-xs font-extrabold tabular-nums text-white">{r.count}</span>
        </span>
        {/* Written out, not a tooltip: a phone never hovers (HW §12.5). */}
        {r.home && <span className="text-xs font-bold leading-snug text-violet-200">{HOME_SERVER_HINT}</span>}
        {(r.people || r.selected) && (
          <span className="flex items-center gap-2 text-xs font-bold text-white/70">
            {r.people && <span>{r.people}</span>}
            {r.selected && <span className="ml-auto text-zooa-lime">Selected</span>}
          </span>
        )}
      </button>
    </li>
  );
}

export function ServerPicker({ onPicked }: { onPicked?: () => void }) {
  const { servers, serversMe, pickServer, serverId } = useWorld();
  const { toast } = useLobby();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rows = servers ? serverRows(servers, serversMe ? { ...serversMe, selected: serverId } : null) : null;
  const pinned = serversMe?.pinned;

  const onPick = async (id: string) => {
    if (id === serverId) {
      onPicked?.();
      return;
    }
    setBusy(true);
    setError(null);
    const r = await pickServer(id);
    setBusy(false);
    if (r.ok) {
      toast(`Server ${worldServerName(id)}`);
      onPicked?.();
    } else if (r.error !== "unknown") {
      setError(serverPickErrorLabel(r.error, worldServerName(r.serverId ?? serverId ?? id)));
    } else {
      setError("Could not switch servers — try again");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-3 md:p-4 [@media(max-height:500px)]:gap-2 [@media(max-height:500px)]:p-2">
      {pinned && (
        <p role="status" className="rounded-xl border-2 border-black bg-amber-300/90 px-3 py-1.5 font-body text-sm font-extrabold text-black">
          {serverPickErrorLabel(pinned.reason === "in_raid" ? "in_raid" : "party_elsewhere", worldServerName(pinned.serverId))}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-xl border-2 border-black bg-red-900/80 px-3 py-1.5 font-body text-sm font-extrabold text-white">
          {error}
        </p>
      )}
      {rows ? (
        <ul className="grid min-h-0 flex-1 content-start gap-2 overflow-y-auto overscroll-contain md:grid-cols-2">
          {rows.map((r) => (
            <Row key={r.id} r={r} busy={busy} onPick={(id) => void onPick(id)} />
          ))}
        </ul>
      ) : (
        <p className="font-body text-sm font-bold text-white/60">Loading servers…</p>
      )}
      <p className="font-body text-xs font-bold text-white/55">{newServerLabel()}</p>
    </div>
  );
}
