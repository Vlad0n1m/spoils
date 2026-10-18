/**
 * An in-memory W for the hop tests (WP-8; docs/HEX_WORLD.md §7.6): the state machine of apps/web lib/inventory/hop.ts on
 * maps instead of tables — the same shared verdicts (commitVerdict, abortVerdict, arriveVerdict, rejoinVerdict), the
 * same order of checks, a location for every uid (a room's match id, "stash", "destroyed") so a test can prove that
 * no uid is ever duplicated or lost, and fault injection on every call: W down, the request lost before W, the answer
 * lost after W applied it. The real web runs the same scenarios against Postgres (apps/web src/lib/inventory/hop.test.ts).
 * Test code only (no production path imports it).
 */
import {
  GATE,
  HOP,
  abortVerdict,
  arriveVerdict,
  commitVerdict,
  hopClosedReason,
  hopReserveExpired,
  rejoinVerdict,
  itemsHashOf,
  snapshotHashOk,
  type AssignedHop,
  type EndTransit,
  type HopAbortRequest,
  type HopAbortResponse,
  type HopArriveRequest,
  type HopArriveResponse,
  type HopCommitRequest,
  type HopCorruptRequest,
  type HopCorruptResponse,
  type HopCommitResponse,
  type HopCommitted,
  type HopReserveRequest,
  type HopReserveResponse,
  type HopState,
  type InflightHop,
  type JoinTicket,
  type PlayerExitReport,
  type TransitSnapshot,
} from "@extract/shared";

export type WCall = "reserve" | "commit" | "abort" | "arrive" | "corrupt";
/**
 * drop_request: W never sees the call; drop_answer: W applies it and the answer is lost (the caller sees no answer);
 * tamper_answer: W applies it and the answer's snapshot is damaged on the way (an item gone, the itemsHash kept) — what
 * room B must refuse (HW §7.6 step 8).
 */
export type WFault = "drop_request" | "drop_answer" | "tamper_answer";

interface Room {
  matchId: string;
  tileKey: string;
  running: boolean;
  /** Heartbeat fresh (a dead host: false). */
  alive: boolean;
  endsAt: number;
}
interface Entry {
  entryId: string;
  userId: string;
  matchId: string;
  legNo: number;
  status: "active" | "exited" | "voided";
  /** The lobby room (leg 0): fungibles come back on a void only there. */
  firstMatch: string;
}
interface Hop {
  hopId: string;
  entryId: string;
  userId: string;
  legNo: number;
  from: string;
  to: string | null;
  state: HopState;
  reservedAt: number;
  snapshot: TransitSnapshot | null;
  response: HopCommitted | null;
  /** Settled as corrupt (hop/corrupt or W's own check at the arrive). */
  corrupt?: boolean;
  /** W's clock of the commit (AssignedHop.committedAt). */
  committedAt?: number;
  /** W's clock of the arrive that handed the snapshot out (null: closed without an arrival). */
  arrivedAt?: number;
  /** Why a hop closed without an arrival (apps/web raids.ts closeHopTx: mia_unarrived, room_end, room_void). */
  closed?: string;
}

export class FakeW {
  readonly rooms = new Map<string, Room>();
  readonly entries = new Map<string, Entry>();
  readonly hops = new Map<string, Hop>();
  /** uid → where it is: a room's match id while in a raid, "stash:<user>", "destroyed". */
  readonly items = new Map<string, string>();
  /** uid → its owner, for the gear a lobby entry locked (a void gives it back; a find created at a commit has none). */
  readonly gear = new Map<string, string>();
  /** W does not answer at all. */
  down = false;
  readonly faults: Array<{ call: WCall; fault: WFault; times: number; match?: (body: unknown) => boolean }> = [];
  readonly calls: Array<{ call: WCall; body: unknown; answered: boolean }> = [];
  /** Uids moved by each committed hop (the transit_conservation check of the tests). */
  readonly moved = new Map<string, string[]>();
  /** The A-13 flags a corrupt hop raised (severity 3, who found it). */
  readonly flags: Array<{ hopId: string; severity: 3; by: "B" | "W"; reason: string }> = [];
  /** The world and protocol the transit tickets name (an end-to-end test's host checks them). */
  worldId = "";
  protoV = 0;
  /** Where B's host is ("/h1"). */
  hostPath = "";

  /**
   * `sign`: signs the transit tickets the commit hands out (an end-to-end test over WebSocket needs real ones); without
   * it they carry a dummy signature (the sim tests call the arrival path directly).
   */
  constructor(
    private readonly now: () => number,
    private readonly sign: ((t: Omit<JoinTicket, "sig">) => JoinTicket) | null = null,
  ) {}

  addRoom(matchId: string, tileKey: string, endsAt: number, route: { roomId?: string; mapId?: string; mapHash?: string } = {}): void {
    this.rooms.set(matchId, { matchId, tileKey, running: true, alive: true, endsAt });
    if (route.roomId) this.roomIds.set(matchId, route.roomId);
    if (route.mapId) this.mapIds.set(matchId, route.mapId);
    if (route.mapHash) this.mapHashes.set(matchId, route.mapHash);
  }
  private readonly roomIds = new Map<string, string>();
  private readonly mapIds = new Map<string, string>();
  private readonly mapHashes = new Map<string, string>();

  /** raids/enter of a lobby entry: its gear (uids) moves into the room. */
  admit(entryId: string, userId: string, matchId: string, uids: readonly string[]): void {
    this.entries.set(entryId, { entryId, userId, matchId, legNo: 0, status: "active", firstMatch: matchId });
    for (const u of uids) {
      this.items.set(u, matchId);
      this.gear.set(u, userId);
    }
  }

  fault(call: WCall, fault: WFault, times = 1, match?: (body: unknown) => boolean): void {
    this.faults.push({ call, fault, times, ...(match ? { match } : {}) });
  }

  private take(call: WCall, body: unknown): WFault | null {
    const i = this.faults.findIndex((f) => f.call === call && f.times > 0 && (!f.match || f.match(body)));
    if (i < 0) return null;
    const f = this.faults[i]!;
    f.times--;
    if (f.times <= 0) this.faults.splice(i, 1);
    return f.fault;
  }

  /** One call through the faults: null when W is down or the request / the answer is lost. */
  private async through<T>(call: WCall, body: unknown, apply: () => T): Promise<T | null> {
    await Promise.resolve();
    if (this.down) {
      this.calls.push({ call, body, answered: false });
      return null;
    }
    const f = this.take(call, body);
    if (f === "drop_request") {
      this.calls.push({ call, body, answered: false });
      return null;
    }
    const out = apply();
    this.calls.push({ call, body, answered: f !== "drop_answer" });
    if (f === "tamper_answer") return tamper(out);
    return f === "drop_answer" ? null : out;
  }

  private ticket(h: Hop): HopCommitted {
    const b = this.rooms.get(h.to!)!;
    const unsigned: Omit<JoinTicket, "sig"> = { userId: h.userId, nickname: h.snapshot?.nickname ?? "x", issuedAt: Date.now(), loadoutId: "", matchId: h.to!, entryId: h.entryId, ...(this.worldId ? { worldId: this.worldId } : {}), tileKey: b.tileKey, ...(this.protoV ? { protoV: this.protoV } : {}), hopId: h.hopId };
    const ticket: JoinTicket = this.sign ? this.sign(unsigned) : { ...unsigned, sig: "test" };
    return { status: "committed", ticket, ...this.route(h.to!) };
  }

  reserve(req: HopReserveRequest): Promise<HopReserveResponse | null> {
    return this.through("reserve", req, (): HopReserveResponse => {
      const now = this.now();
      const a = this.rooms.get(req.fromMatch);
      const e = this.entries.get(req.entryId);
      if (!a?.running || !e) return { status: "denied", deny: "busy" };
      const prev = this.hops.get(req.hopId);
      if (prev) return prev.state === "reserved" && prev.to ? { status: "reserved", ...this.route(prev.to) } : { status: "denied", deny: "busy" };
      if (e.status !== "active" || e.matchId !== req.fromMatch || e.legNo !== req.legNo) return { status: "denied", deny: "busy" };
      for (const h of this.hops.values()) {
        if (h.entryId !== e.entryId || (h.state !== "reserved" && h.state !== "committed")) continue;
        if (h.state === "reserved" && hopReserveExpired(h.reservedAt, now)) {
          h.state = "expired";
          continue;
        }
        return { status: "denied", deny: "busy" };
      }
      const b = [...this.rooms.values()].find((r) => r.tileKey === req.toTile && r.running);
      if (!b || !b.alive) return { status: "denied", deny: "busy" };
      if (b.endsAt - now <= GATE.CLOSE_MS) return { status: "denied", deny: "too_late" };
      this.hops.set(req.hopId, { hopId: req.hopId, entryId: e.entryId, userId: e.userId, legNo: req.legNo, from: req.fromMatch, to: b.matchId, state: "reserved", reservedAt: now, snapshot: null, response: null });
      return { status: "reserved", ...this.route(b.matchId) };
    });
  }

  private route(matchId: string) {
    const b = this.rooms.get(matchId)!;
    return { toMatch: matchId, roomId: this.roomIds.get(matchId) ?? `room-${b.tileKey}`, hostPath: this.hostPath, tileKey: b.tileKey, mapId: this.mapIds.get(matchId) ?? "", mapHash: this.mapHashes.get(matchId) ?? "" };
  }

  commit(req: HopCommitRequest): Promise<HopCommitResponse | null> {
    return this.through("commit", req, (): HopCommitResponse => {
      const now = this.now();
      const h = this.hops.get(req.hopId) ?? null;
      const v = commitVerdict(h ? { state: h.state, reservedAt: h.reservedAt, reason: reasonOf(h) } : null, now);
      if (v === "replay") return h!.response!;
      if (v === "settled") return { status: "settled", reason: hopClosedReason({ state: h!.state, reason: reasonOf(h!) })! };
      if (v === "expire") {
        h!.state = "expired";
        return { status: "refused", reason: "expired" };
      }
      if (typeof v === "object") return { status: "refused", reason: v.refuse };
      const close = (reason: "entry_moved" | "room_ended" | "dest_closing" | "dest_offline" | "hash_mismatch"): HopCommitResponse => {
        h!.state = "expired";
        return { status: "refused", reason };
      };
      const e = this.entries.get(h!.entryId)!;
      if (e.status !== "active" || e.matchId !== h!.from || e.legNo !== h!.legNo) return close("entry_moved");
      const a = this.rooms.get(h!.from)!;
      const b = this.rooms.get(h!.to!)!;
      if (!a.running) return close("room_ended");
      if (!b.running || b.endsAt - now <= HOP.COMMIT_MIN_LEFT_MS) return close("dest_closing");
      if (!b.alive) return close("dest_offline");
      if (!snapshotHashOk(req.snapshot)) return close("hash_mismatch");
      const moved: string[] = [];
      const kept = req.snapshot.items.filter((it) => {
        if (!it.uid) return true;
        const at = this.items.get(it.uid);
        if (at === a.matchId || (at === undefined && (it.origin === "mint" || it.origin === "alpha" || it.origin === "first_raid"))) {
          this.items.set(it.uid, b.matchId);
          moved.push(it.uid);
          return true;
        }
        return false;
      });
      for (const it of req.snapshot.destroyed ?? []) if (it.uid && this.items.get(it.uid) === a.matchId) this.items.set(it.uid, "destroyed");
      this.moved.set(h!.hopId, moved);
      e.matchId = b.matchId;
      e.legNo = h!.legNo + 1;
      h!.state = "committed";
      h!.committedAt = now;
      h!.snapshot = { ...req.snapshot, items: kept.map((i) => (i.uid ? { ...i, origin: "loadout" as const } : i)), itemsHash: itemsHashOf(kept, req.snapshot.res) };
      h!.response = this.ticket(h!);
      return h!.response;
    });
  }

  abort(req: HopAbortRequest): Promise<HopAbortResponse | null> {
    return this.through("abort", req, (): HopAbortResponse => {
      const h = this.hops.get(req.hopId) ?? null;
      const v = abortVerdict(h ? { state: h.state, reason: reasonOf(h) } : null);
      if (v === "replay") return h!.response!;
      if (v === "settled") return { status: "settled", reason: hopClosedReason({ state: h!.state, reason: reasonOf(h!) })! };
      if (v === "abort") h!.state = "aborted";
      if (v === "tombstone") {
        const e = this.entries.get(req.entryId);
        this.hops.set(req.hopId, { hopId: req.hopId, entryId: req.entryId, userId: e?.userId ?? "", legNo: 0, from: req.fromMatch, to: null, state: "aborted", reservedAt: this.now(), snapshot: null, response: null });
      }
      return { status: "aborted" };
    });
  }

  arrive(req: HopArriveRequest): Promise<HopArriveResponse | null> {
    return this.through("arrive", req, (): HopArriveResponse => {
      const h = this.hops.get(req.hopId) ?? null;
      const v = arriveVerdict(h && h.to ? { state: h.state, toMatch: h.to } : null, req.matchId);
      if (v === "already_arrived") {
        // apps/web hop.ts arriveHop (plan §5 п. 562): the same snapshot again while the session is on that leg here.
        const e = this.entries.get(h!.entryId);
        const again = !h!.corrupt && h!.snapshot && snapshotHashOk(h!.snapshot) && e?.status === "active" && e.matchId === req.matchId && e.legNo === h!.legNo + 1;
        return { status: "already_arrived", entryId: h!.entryId, legNo: h!.legNo + 1, ...(again ? { snapshot: h!.snapshot! } : {}) };
      }
      if (typeof v === "object") return { status: "refused", reason: v.refuse };
      const e = this.entries.get(h!.entryId)!;
      if (e.status !== "active" || e.matchId !== req.matchId || e.legNo !== h!.legNo + 1) return { status: "refused", reason: "entry_moved" };
      // W's own check of what it hands out (apps/web hop.ts arriveHop): a snapshot that does not add up is settled as
      // corrupt at once (hop-corrupt.ts) and refused.
      if (!snapshotHashOk(h!.snapshot!)) {
        this.settleCorrupt(h!, "W", "items_hash");
        return { status: "refused", reason: "hash_mismatch" };
      }
      h!.state = "arrived";
      h!.arrivedAt = this.now();
      return { status: "arrived", snapshot: h!.snapshot! };
    });
  }

  /** POST hop/corrupt (B refused a snapshot that does not add up): the A-13 flag, the session voided. */
  corrupt(req: HopCorruptRequest): Promise<HopCorruptResponse | null> {
    return this.through("corrupt", req, (): HopCorruptResponse => {
      const h = this.hops.get(req.hopId);
      if (!h || h.to !== req.matchId || h.corrupt || (h.state !== "committed" && h.state !== "arrived")) return { status: "ignored" };
      return { status: this.settleCorrupt(h, "B", req.reason) ? "voided" : "ignored" };
    });
  }

  /** apps/web hop-corrupt.ts: the hop closes (arrived, corrupt), the flag, the session voided in B (its gear back). */
  private settleCorrupt(h: Hop, by: "B" | "W", reason: string): boolean {
    h.state = "arrived";
    h.corrupt = true;
    this.flags.push({ hopId: h.hopId, severity: 3, by, reason });
    const e = this.entries.get(h.entryId);
    if (!e || e.status !== "active" || e.matchId !== h.to || e.legNo !== h.legNo + 1) return false;
    this.voidEntry(e, h.to!);
    return true;
  }

  /** raids/exit of a session's final leg: extracted uids in this room → stash, lost / destroyed → destroyed. */
  exit(r: PlayerExitReport): void {
    const e = this.entries.get(r.entryId ?? "");
    if (!e || e.status !== "active" || e.matchId !== r.matchId) return;
    e.status = "exited";
    for (const s of r.extracted) if (s.uid && this.items.get(s.uid) === r.matchId) this.items.set(s.uid, `stash:${r.userId}`);
    for (const s of r.extracted) if (s.uid && !this.items.has(s.uid)) this.items.set(s.uid, `stash:${r.userId}`);
    for (const s of [...r.lost, ...r.destroyed]) if (s.uid && this.items.get(s.uid) === r.matchId) this.items.set(s.uid, "destroyed");
  }

  /**
   * raids/end of a room (apps/web raids.ts applyEnd: settleHopsAtEnd, miaUnarrived, the void of unlisted entries, the
   * sweep): committed hops out of it answer their tickets; a reserved one expires and its frozen session is MIA by its leg
   * (or void after HOP.ABORT_AFTER_MS without W); of the active entries the room did not list (`listed` = the end report's
   * `entries`), one committed into this room that never arrived is MIA (its hop closes, plan §5 п. 563), one W marked
   * arrived that the room never placed (the arrive's answer lost) and a never-materialized lobby entry are void (their
   * gear in this room back); every hop still committed into the room closes; anything left in the room is destroyed.
   */
  end(matchId: string, inflight: readonly InflightHop[] = [], listed: readonly string[] = []): EndTransit[] {
    const room = this.rooms.get(matchId)!;
    if (!room.running) {
      // A repeat of the end: the committed hops out of it still get their tickets (closed ones do not).
      return [...this.hops.values()].filter((h) => h.from === matchId && h.state === "committed").map((h) => ({ hopId: h.hopId, userId: h.userId, msg: { ...this.route(h.to!), ticket: h.response!.ticket } }));
    }
    const out: EndTransit[] = [];
    const inf = new Map(inflight.map((x) => [x.hopId, x]));
    const settled = new Set<string>();
    const ids = new Set([...[...this.hops.values()].filter((h) => h.from === matchId && (h.state === "reserved" || h.state === "committed")).map((h) => h.hopId), ...inf.keys()]);
    for (const id of ids) {
      const h = this.hops.get(id);
      const f = inf.get(id);
      if (h && (h.state === "committed" || h.state === "arrived")) {
        settled.add(h.entryId);
        if (h.state === "committed") out.push({ hopId: id, userId: h.userId, msg: { ...this.route(h.to!), ticket: h.response!.ticket } });
        continue;
      }
      if (h?.state === "reserved") h.state = "expired";
      if (!f) continue;
      const e = this.entries.get(f.entryId);
      if (!e || e.status !== "active" || e.matchId !== matchId) continue;
      settled.add(e.entryId);
      if (f.commitUnreachableMs >= HOP.ABORT_AFTER_MS) {
        e.status = "voided";
        for (const [u, at] of this.items) if (at === matchId && f.report.lost.some((s) => s.uid === u)) this.items.set(u, this.gear.has(u) ? `stash:${this.gear.get(u)}` : "destroyed");
      } else {
        e.status = "exited";
        for (const s of f.report.lost) if (s.uid && this.items.get(s.uid) === matchId) this.items.set(s.uid, "destroyed");
      }
    }
    const shown = new Set(listed);
    for (const e of this.entries.values()) {
      if (e.status !== "active" || e.matchId !== matchId || shown.has(e.entryId) || settled.has(e.entryId)) continue;
      const committed = [...this.hops.values()].find((x) => x.entryId === e.entryId && x.to === matchId && x.state === "committed");
      if (committed) {
        e.status = "exited";
        committed.state = "arrived";
        committed.closed = "mia_unarrived";
        continue;
      }
      this.voidEntry(e, matchId);
    }
    for (const h of this.hops.values()) {
      if (h.to === matchId && h.state === "committed") {
        h.state = "arrived";
        h.closed = "room_end";
      }
    }
    for (const e of this.entries.values()) if (e.status === "active" && e.matchId === matchId) e.status = "voided";
    for (const [u, at] of this.items) if (at === matchId) this.items.set(u, "destroyed");
    room.running = false;
    return out;
  }

  /** apps/web voidEntryTx: the session's gear in this room back to its owner, finds lost (swept with the room). */
  private voidEntry(e: Entry, matchId: string): void {
    e.status = "voided";
    for (const [u, at] of this.items) if (at === matchId && this.gear.get(u) === e.userId) this.items.set(u, `stash:${e.userId}`);
  }

  /**
   * The void of a room whose host died (apps/web raids.ts voidRaidTx: void-orphans / the stale void): every uid in the
   * room goes back to its owner when it is gear of a lobby loadout, anything else (a find) is destroyed; reserved hops out
   * of it expire, hops committed into it close (п. 563); its active sessions are voided.
   */
  voidRoom(matchId: string): void {
    const room = this.rooms.get(matchId)!;
    if (!room.running) return;
    for (const [u, at] of this.items) if (at === matchId) this.items.set(u, this.gear.has(u) ? `stash:${this.gear.get(u)}` : "destroyed");
    for (const h of this.hops.values()) {
      if (h.from === matchId && h.state === "reserved") h.state = "expired";
      if (h.to === matchId && h.state === "committed") {
        h.state = "arrived";
        h.closed = "room_void";
      }
    }
    for (const e of this.entries.values()) if (e.status === "active" && e.matchId === matchId) e.status = "voided";
    room.running = false;
  }

  /** WorldAssignment.hops (apps/web hop.ts hopsInto): open hops into the running rooms `toMatches`. */
  assigned(toMatches: readonly string[]): AssignedHop[] {
    const into = new Set(toMatches);
    return [...this.hops.values()]
      .filter((h) => h.to && into.has(h.to) && this.rooms.get(h.to)?.running && (h.state === "reserved" || h.state === "committed"))
      .map((h) => ({ hopId: h.hopId, entryId: h.entryId, userId: h.userId, toMatch: h.to!, state: h.state as "reserved" | "committed", committedAt: h.state === "committed" ? (h.committedAt ?? null) : null }));
  }

  /**
   * The rejoin of a user's active session by its last hop (apps/web lobby/join.ts hexJoin `rejoinOnly`): none → null;
   * reserved → in_transit; committed → a fresh transit ticket into B; otherwise a plain rejoin into the entry's room.
   */
  rejoin(userId: string): null | { status: "in_transit" } | { status: "rejoin"; matchId: string; ticket?: JoinTicket } {
    const e = [...this.entries.values()].find((x) => x.userId === userId && x.status === "active");
    if (!e || !this.rooms.get(e.matchId)?.running) return null;
    const last = [...this.hops.values()].filter((h) => h.entryId === e.entryId && h.to).sort((a, b) => a.reservedAt - b.reservedAt).at(-1) ?? null;
    const v = rejoinVerdict(last ? { state: last.state, reservedAt: last.reservedAt } : null, this.now());
    if (v === "in_transit") return { status: "in_transit" };
    if (v === "transit" && last!.to === e.matchId) return { status: "rejoin", matchId: e.matchId, ticket: this.ticket(last!).ticket };
    return { status: "rejoin", matchId: e.matchId };
  }
}

/** raid_hops.reason of a hop as the web keeps it: why it closed without an arrival (п. 563), or corrupt (п. 568). */
function reasonOf(h: Hop): string | null {
  return h.closed ?? (h.corrupt ? "corrupt" : null);
}

/** tamper_answer: a copy of the answer whose snapshot lost its last unique (the itemsHash left as it was). */
function tamper<T>(out: T): T {
  const o = out as unknown as { snapshot?: TransitSnapshot };
  if (!o || typeof o !== "object" || !o.snapshot) return out;
  const items = [...o.snapshot.items];
  const i = items.map((x) => !!x.uid).lastIndexOf(true);
  if (i >= 0) items.splice(i, 1);
  return { ...(out as object), snapshot: { ...o.snapshot, items } } as T;
}
