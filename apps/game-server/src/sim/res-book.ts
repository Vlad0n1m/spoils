/**
 * The room's resource book (WP-10, HW §9.8–§9.9): which units (event, seq) the resource stacks of this room hold and
 * where they came from. A stack in a slot, on the ground or in a body is a fungible item (`res_<key>`, qty) whose
 * InvItem.ref is a room-local key of its LOT — the provenance (ResProv: event, minted to, guild by snapshot, the acq
 * chain, the last corpse_kill) and its carrier (the human whose hands it was in last). Stacks merge only within one
 * lot (shared canMerge reads `ref`), so a lot's units are interchangeable and the book keeps only how many seqs each lot
 * has: |seqs(lot)| = Σ qty of the stacks with its ref, wherever they lie. Moves keep that equation:
 *
 *   - a grant adds seqs to the receiver's lot;
 *   - a take from the ground or a body by another human moves seqs to the taker's lot (provAfterTake: pass /
 *     corpse_kill / ground_gift / corpse_free) — taken from the END of the old lot;
 *   - what leaves the room with its carrier (an extract, a hop, the units that break at a death) is taken from the
 *     START of the carrier's lot: the carrier's own stacks are the lot's first units (its drops and its body hold the
 *     rest, taken from the end), so the seqs a hop snapshot names are exactly the ones its transfer removes;
 *   - a stack that expires on the ground or with a body is taken from the end and reported (MatchEndReport.resExpired).
 * Nothing here is synced: the clients see only the stacks (def, qty, ref) and the load (SelfState.load).
 */
import { resProvKey, type ResProv, type ResStack } from "@extract/shared";

/** The human whose hands a lot was in last (the acq decision of the next take reads it). */
export interface ResCarrier {
  user: string;
  guild: string | null;
  side: string;
}

export interface ResLot {
  ref: string;
  prov: ResProv;
  carrier: ResCarrier;
  seqs: number[];
}

/** A ref the book hands out ("r<n>"; never a DB id in synced state). */
const REF_RE = /^r\d+$/;
export function isResRef(ref: string | undefined): boolean {
  return !!ref && REF_RE.test(ref);
}

export class ResBook {
  private readonly lots = new Map<string, ResLot>();
  private readonly byKey = new Map<string, string>();
  private n = 0;

  /** The lot of a provenance and carrier (created empty on first use). */
  ref(prov: ResProv, carrier: ResCarrier): string {
    const key = `${resProvKey(prov)}#${carrier.user}`;
    const have = this.byKey.get(key);
    if (have) return have;
    const ref = `r${++this.n}`;
    this.lots.set(ref, { ref, prov: { ...prov, acq: [...prov.acq] }, carrier: { ...carrier }, seqs: [] });
    this.byKey.set(key, ref);
    return ref;
  }

  lot(ref: string | undefined): ResLot | undefined {
    return ref ? this.lots.get(ref) : undefined;
  }

  add(ref: string, seqs: readonly number[]): void {
    const l = this.lots.get(ref);
    if (!l) throw new Error(`res book: unknown lot ${ref}`);
    l.seqs.push(...seqs);
  }

  size(ref: string): number {
    return this.lots.get(ref)?.seqs.length ?? 0;
  }

  /** The first `q` seqs of a lot (what its carrier holds), without taking them. */
  peekStart(ref: string, q: number): number[] {
    return (this.lots.get(ref)?.seqs ?? []).slice(0, Math.max(0, Math.floor(q)));
  }

  /** Takes the first `q` seqs (the carrier's own stacks leave the room). */
  takeStart(ref: string, q: number): number[] {
    const l = this.lots.get(ref);
    if (!l) return [];
    return l.seqs.splice(0, Math.max(0, Math.min(l.seqs.length, Math.floor(q))));
  }

  /** Takes the last `q` seqs (a drop or a body's stack moves on or expires). */
  takeEnd(ref: string, q: number): number[] {
    const l = this.lots.get(ref);
    if (!l) return [];
    const k = Math.max(0, Math.min(l.seqs.length, Math.floor(q)));
    return k === 0 ? [] : l.seqs.splice(l.seqs.length - k, k);
  }

  /** `q` units of lot `from` go to lot `to` (a take by another human): from the end of the old lot. */
  move(from: string, to: string, q: number): number[] {
    if (from === to) return [];
    const seqs = this.takeEnd(from, q);
    this.add(to, seqs);
    return seqs;
  }

  /** Every lot (tests, the end report). */
  all(): IterableIterator<ResLot> {
    return this.lots.values();
  }

  /** Units in the room by event (the invariant: the stacks hold as many). */
  units(): number {
    let n = 0;
    for (const l of this.lots.values()) n += l.seqs.length;
    return n;
  }
}

/** A lot's units as a report stack (exit, hop). */
export function stackOf(lot: ResLot, seqs: number[]): ResStack {
  const p = lot.prov;
  const out: ResStack = { ev: p.ev, seqs, def: p.def, mu: p.mu, mg: p.mg, acq: [...p.acq] };
  if (p.ground) out.ground = true;
  if (p.tk) out.tk = p.tk;
  if (p.tv) out.tv = p.tv;
  if (p.tg !== undefined) out.tg = p.tg;
  if (p.kid) out.kid = p.kid;
  return out;
}

/** Stacks of the same event and provenance in one (the report merges what the client kept in several slots). */
export function mergeStacks(stacks: readonly ResStack[]): ResStack[] {
  const by = new Map<string, ResStack>();
  for (const s of stacks) {
    if (s.seqs.length === 0) continue;
    const k = resProvKey(s);
    const have = by.get(k);
    if (have) have.seqs.push(...s.seqs);
    else by.set(k, { ...s, seqs: [...s.seqs], acq: [...s.acq] });
  }
  return [...by.values()];
}
