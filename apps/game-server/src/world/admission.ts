/**
 * Which directory admits the joins of this process (BattleRoom.onAuth): the Steppe's WorldDirectory, or a
 * hex host's TileDirectory (WP-7; index.ts sets it when WORLD_SERVER_ID is set). The Steppe checks the
 * map hash against the process' one map before admitting; a hex host checks it per tile inside admit.
 */
import type { JoinTicket } from "@extract/shared";
import { worldDirectory } from "./directory.js";

export interface Admitter {
  readonly kind: "steppe" | "hex";
  admit(t: JoinTicket, options: unknown): Promise<void>;
}

let active: Admitter = { kind: "steppe", admit: (t) => worldDirectory.admit(t) };

export function activeAdmitter(): Admitter {
  return active;
}

export function setAdmitter(a: Admitter): void {
  active = a;
}
