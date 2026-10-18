/**
 * Join tickets: the game server trusts a player's identity only through the web API's HMAC.
 * Rooms call verifyJoinTicket in onAuth; anything malformed, forged, stale or unverifiable is null.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { JOIN_TICKET_TTL_MS, PARTY, joinTicketPayload, type JoinTicket } from "@extract/shared";

/** Clocks of the web API and the game server may disagree a little. */
const MAX_FUTURE_SKEW_MS = 30_000;
const MAX_USER_ID_LEN = 128;
const MAX_NICKNAME_LEN = 24;
/** Loadout ids are DB uuids; "" = free kit. Anything else cannot be a real loadout. */
const LOADOUT_ID_RE = /^(?:[0-9a-zA-Z-]{1,64})?$/;
/** WORLD v6 matchId / entryId: a uuid, or "" / absent (legacy tickets). */
const OPT_UUID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i;
/** Alpha: a cosmetic skin id ("" = none). */
const SKIN_ID_RE = /^(?:[a-z0-9-]{1,40})?$/;
/** Hex world (WP-7): a world server id ("eu1") and a tile key ("q,r"). */
const WORLD_ID_RE = /^[a-z0-9]{1,16}$/;
const TILE_KEY_RE = /^-?\d{1,2},-?\d{1,2}$/;

let warnedNoSecret = false;

/** Accepts the ticket object or its JSON string (clients may pass either as a join option). */
export function verifyJoinTicket(raw: unknown, now = Date.now()): JoinTicket | null {
  const secret = process.env.GAME_SERVER_HMAC_SECRET;
  if (!secret) {
    if (!warnedNoSecret) {
      warnedNoSecret = true;
      console.error("[auth] GAME_SERVER_HMAC_SECRET is not set — every join ticket is rejected");
    }
    return null;
  }

  let obj: unknown = raw;
  if (typeof raw === "string") {
    if (raw.length > 4096) return null;
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const t = obj as Record<string, unknown>;
  const { userId, nickname, issuedAt, sig } = t;
  // "" = free kit. Missing is read as "" (the signature still has to cover it).
  const loadoutId = t.loadoutId === undefined ? "" : t.loadoutId;
  if (typeof loadoutId !== "string" || !LOADOUT_ID_RE.test(loadoutId)) return null;
  // WORLD v6: the shard and the entry the web minted at /api/world/join (both signed).
  const matchId = t.matchId === undefined ? "" : t.matchId;
  const entryId = t.entryId === undefined ? "" : t.entryId;
  if (typeof matchId !== "string" || !OPT_UUID_RE.test(matchId)) return null;
  if (typeof entryId !== "string" || !OPT_UUID_RE.test(entryId)) return null;
  // Party (party.ts): the drop this join follows and the caller's party, both signed after the
  // WORLD v6 fields (joinTicketPayload signs the old string when neither is present).
  const dropId = t.dropId === undefined ? "" : t.dropId;
  const partyId = t.partyId === undefined ? "" : t.partyId;
  if (typeof dropId !== "string" || !OPT_UUID_RE.test(dropId)) return null;
  if (typeof partyId !== "string" || !OPT_UUID_RE.test(partyId)) return null;
  // The drop's member count (signed after the party fields): the seats the shard holds for the drop.
  const dropSize = t.dropSize;
  if (dropSize !== undefined && (typeof dropSize !== "number" || !Number.isSafeInteger(dropSize) || dropSize < 1 || dropSize > PARTY.MAX_SIZE)) return null;
  // Alpha extras (signed after everything else, only when present).
  const tutorial = t.tutorial;
  if (tutorial !== undefined && typeof tutorial !== "boolean") return null;
  const skin = t.skin === undefined ? "" : t.skin;
  if (typeof skin !== "string" || !SKIN_ID_RE.test(skin)) return null;
  // Hex world (WP-7): the room's world and tile, the client's protocol (signed last, only when present).
  const { worldId, tileKey, protoV } = t;
  if (worldId !== undefined && (typeof worldId !== "string" || !WORLD_ID_RE.test(worldId))) return null;
  if (tileKey !== undefined && (typeof tileKey !== "string" || !TILE_KEY_RE.test(tileKey))) return null;
  if (protoV !== undefined && (typeof protoV !== "number" || !Number.isSafeInteger(protoV) || protoV < 0 || protoV > 0xffff)) return null;
  // WP-8: a transit ticket's hop (signed after everything else, only when present).
  const hopId = t.hopId;
  if (hopId !== undefined && (typeof hopId !== "string" || !OPT_UUID_RE.test(hopId) || hopId === "")) return null;
  if (typeof userId !== "string" || userId.length < 1 || userId.length > MAX_USER_ID_LEN) return null;
  if (typeof nickname !== "string") return null;
  const nickLen = [...nickname].length;
  if (nickLen < 1 || nickLen > MAX_NICKNAME_LEN) return null;
  if (typeof issuedAt !== "number" || !Number.isSafeInteger(issuedAt) || issuedAt <= 0) return null;
  if (typeof sig !== "string" || !/^[0-9a-f]{64}$/i.test(sig)) return null;

  if (issuedAt > now + MAX_FUTURE_SKEW_MS) return null;
  if (now - issuedAt > JOIN_TICKET_TTL_MS) return null;

  const expected = createHmac("sha256", secret)
    .update(
      joinTicketPayload({
        userId,
        nickname,
        issuedAt,
        loadoutId,
        matchId,
        entryId,
        dropId,
        partyId,
        ...(dropSize !== undefined ? { dropSize } : {}),
        ...(tutorial ? { tutorial } : {}),
        ...(skin ? { skin } : {}),
        ...(worldId !== undefined ? { worldId } : {}),
        ...(tileKey !== undefined ? { tileKey } : {}),
        ...(protoV !== undefined ? { protoV } : {}),
        ...(hopId !== undefined ? { hopId } : {}),
      }),
    )
    .digest();
  const given = Buffer.from(sig, "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  const out: JoinTicket = { userId, nickname, issuedAt, loadoutId, sig: sig.toLowerCase() };
  if (matchId) out.matchId = matchId.toLowerCase();
  if (entryId) out.entryId = entryId.toLowerCase();
  // A drop is only ever followed as a party (contract: never a dropId without its partyId); a ticket
  // that still has one alone verified, but drops solo.
  if (partyId) {
    out.partyId = partyId.toLowerCase();
    if (dropId) {
      out.dropId = dropId.toLowerCase();
      if (dropSize !== undefined) out.dropSize = dropSize;
    }
  }
  if (tutorial) out.tutorial = true;
  if (skin) out.skin = skin;
  if (worldId !== undefined) out.worldId = worldId;
  if (tileKey !== undefined) out.tileKey = tileKey;
  if (protoV !== undefined) out.protoV = protoV;
  if (hopId !== undefined) out.hopId = hopId.toLowerCase();
  return out;
}

/** Test helper and the format the web API uses (apps/web/src/lib/join-ticket.ts). */
export function signJoinTicket(
  who: {
    userId: string;
    nickname: string;
    issuedAt: number;
    loadoutId?: string;
    matchId?: string;
    entryId?: string;
    dropId?: string;
    partyId?: string;
    dropSize?: number;
    tutorial?: boolean;
    skin?: string;
    worldId?: string;
    tileKey?: string;
    protoV?: number;
    hopId?: string;
  },
  secret: string,
): JoinTicket {
  const t: Omit<JoinTicket, "sig"> = { ...who, loadoutId: who.loadoutId ?? "" };
  if (!t.matchId) delete t.matchId;
  if (!t.entryId) delete t.entryId;
  if (!t.dropId) delete t.dropId;
  if (!t.partyId) delete t.partyId;
  if (t.dropSize === undefined || !t.dropId) delete t.dropSize;
  if (!t.tutorial) delete t.tutorial;
  if (!t.skin) delete t.skin;
  if (t.worldId === undefined) delete t.worldId;
  if (t.tileKey === undefined) delete t.tileKey;
  if (t.protoV === undefined) delete t.protoV;
  if (t.hopId === undefined) delete t.hopId;
  const sig = createHmac("sha256", secret).update(joinTicketPayload(t)).digest("hex");
  return { ...t, sig };
}
