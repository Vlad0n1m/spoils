import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import { INTEGRITY } from "@extract/shared";
import type { Db } from "../inventory/db";

/**
 * Session marks (GS §8.2): what lets the graph see two accounts on one device or one network, without
 * keeping either. Only HMAC-SHA256 (INTEGRITY_HASH_SECRET) of `salt|kind|value` is stored, cut to 32 hex
 * chars, where salt = the season id (a new season, new hashes: last season's marks match nothing). Kinds:
 *   ip       the network prefix (IPv4 /24, IPv6 /48), never the address;
 *   dev      the device fingerprint: user agent + GPU renderer (read from the game's own WebGL context,
 *            once known) + screen + hardware + time zone + language + the install id the client keeps in
 *            local storage (POST /api/integrity/device);
 *   visitor  the first-party visitor cookie `sv` (lib/analytics).
 * One row per account, UTC day, kind and hash (hits counted). Rows older than MARKS.RETENTION_DAYS are
 * deleted by the integrity cron. Off unless INTEGRITY_HASH_SECRET is set (≥ 32 chars): the privacy page
 * describes the marks before the secret goes live (plan §3 phase A).
 */

export type MarkKind = "ip" | "dev" | "visitor";

export interface Mark {
  kind: MarkKind;
  hash: string;
}

/** The HMAC secret, or null (marks off). */
export function marksSecret(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const s = env.INTEGRITY_HASH_SECRET?.trim() ?? "";
  return s.length >= 32 ? s : null;
}

export function markHash(secret: string, salt: string, kind: MarkKind, value: string): string {
  return createHmac("sha256", secret).update(`${salt}|${kind}|${value}`).digest("hex").slice(0, 32);
}

/**
 * The network prefix of an address: IPv4 a.b.c.0/24, IPv6 the first 48 bits (IPv4-mapped IPv6 as IPv4).
 * null for anything that is not an address (unknown, a hostname, garbage).
 */
export function ipPrefix(ip: string | null | undefined): string | null {
  let s = (ip ?? "").trim().toLowerCase();
  if (!s || s === "unknown") return null;
  if (s.startsWith("[")) s = s.slice(1, s.indexOf("]") > 0 ? s.indexOf("]") : undefined);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (mapped) s = mapped[1]!;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d+)?$/.exec(s);
  if (v4) {
    const o = v4.slice(1, 5).map(Number);
    if (o.some((x) => x > 255)) return null;
    return `${o[0]}.${o[1]}.${o[2]}.0/${INTEGRITY.MARKS.IPV4_PREFIX}`;
  }
  if (!/^[0-9a-f:]+(%\w+)?$/.test(s) || !s.includes(":")) return null;
  s = s.replace(/%\w+$/, "");
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...new Array<string>(fill).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  const keep = INTEGRITY.MARKS.IPV6_PREFIX / 16;
  return `${groups.slice(0, keep).map((g) => parseInt(g, 16).toString(16)).join(":")}::/${INTEGRITY.MARKS.IPV6_PREFIX}`;
}

/** What the client reports about its device (POST /api/integrity/device), each field bounded. */
export interface DeviceHint {
  gpu: string;
  screen: string;
  tz: string;
  lang: string;
  install: string;
}

const clip = (v: unknown, n: number): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, "").trim().slice(0, n) : "");

/** A device hint from an untrusted body, or null when it carries nothing. */
export function parseDeviceHint(raw: unknown): DeviceHint | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const h: DeviceHint = {
    gpu: clip(o.gpu, 160),
    screen: clip(o.screen, 32),
    tz: clip(o.tz, 64),
    lang: clip(o.lang, 32),
    install: clip(o.install, 64),
  };
  return h.gpu || h.screen || h.tz || h.install ? h : null;
}

/** The fingerprint string the dev mark hashes (user agent included). */
export function deviceString(userAgent: string | null, h: DeviceHint): string {
  return [clip(userAgent, 300), h.gpu, h.screen, h.tz, h.lang, h.install].join("\u001f");
}

/** The marks of one request, hashed (empty when marks are off or nothing is known). */
export function marksOf(
  secret: string | null,
  salt: string,
  input: { ip?: string | null; userAgent?: string | null; device?: DeviceHint | null; visitorId?: string | null },
): Mark[] {
  if (!secret) return [];
  const out: Mark[] = [];
  const prefix = ipPrefix(input.ip);
  if (prefix) out.push({ kind: "ip", hash: markHash(secret, salt, "ip", prefix) });
  if (input.device) out.push({ kind: "dev", hash: markHash(secret, salt, "dev", deviceString(input.userAgent ?? null, input.device)) });
  if (input.visitorId) out.push({ kind: "visitor", hash: markHash(secret, salt, "visitor", input.visitorId.toLowerCase()) });
  return out;
}

const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

/** Upserts the marks of an account for the UTC day of `now` (one statement). */
export async function writeMarks(db: Pick<Db, "execute">, userId: string, salt: string, marks: readonly Mark[], now: Date = new Date()): Promise<void> {
  if (marks.length === 0) return;
  const day = utcDay(now);
  await db.execute(sql`
    insert into session_marks (user_id, day, kind, hash, salt, first_at, last_at, hits)
    values ${sql.join(
      marks.map((m) => sql`(${userId}::uuid, ${day}::date, ${m.kind}, ${m.hash}, ${salt}, ${now}, ${now}, 1)`),
      sql`, `,
    )}
    on conflict (user_id, day, kind, hash) do update
      set last_at = greatest(session_marks.last_at, excluded.last_at), hits = session_marks.hits + 1`);
}

/** Deletes marks older than MARKS.RETENTION_DAYS (the integrity cron). Returns how many rows went. */
export async function purgeOldMarks(db: Pick<Db, "execute">, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - INTEGRITY.MARKS.RETENTION_DAYS * 86_400_000);
  const r = await db.execute(sql`delete from session_marks where day < ${utcDay(cutoff)}::date`);
  return r.rowCount ?? 0;
}

/**
 * Pairs of accounts that share a mark of `kind` (same salt), each of them seen with it on at least
 * `minDays` distinct UTC days since `since`: the graph's dev_h (≥ DEV_H_MIN_DAYS) and visitor (≥ 1)
 * edges, and the weak ip hint of a dossier (`only`: limited to these accounts). Hash values never leave
 * the query; the caller gets the two accounts and the day count. A hash on more than
 * INTEGRITY.CROWD.EDGE_MAX such accounts gives no pairs (markCrowds reports it as a crowd).
 */
export async function sharedMarks(
  db: Pick<Db, "execute">,
  kind: MarkKind,
  minDays: number,
  since: Date,
  only: readonly string[] | null = null,
): Promise<Array<{ a: string; b: string; days: number }>> {
  const ids = only?.filter((u) => /^[0-9a-f-]{36}$/i.test(u)) ?? null;
  if (ids && ids.length < 2) return [];
  const r = await db.execute<{ a: string; b: string; days: number }>(sql`
    with d as (
      select user_id, hash, salt, count(distinct day)::int as days from session_marks
      where kind = ${kind} and day >= ${utcDay(since)}::date
        ${ids ? sql`and user_id = any(${`{${ids.join(",")}}`}::uuid[])` : sql``}
      group by user_id, hash, salt
      having count(distinct day) >= ${minDays}
    ), grp as (
      select hash, salt from d group by hash, salt having count(*) between 2 and ${INTEGRITY.CROWD.EDGE_MAX}
    )
    select x.user_id::text as a, y.user_id::text as b, max(least(x.days, y.days))::int as days
    from d x
    join grp c on c.hash = x.hash and c.salt = x.salt
    join d y on y.hash = x.hash and y.salt = x.salt and y.user_id > x.user_id
    group by x.user_id, y.user_id`);
  return r.rows.map((x) => ({ a: x.a, b: x.b, days: Number(x.days) }));
}

/** A crowd (INTEGRITY.CROWD): one funder, mark or visitor shared by many accounts. */
export interface Crowd {
  /** What is shared: a device hash, a visitor cookie, a first-visit visitor, a wallet funder. */
  kind: "dev" | "visitor" | "origin" | "funder";
  /** A label, never a hash value or an IP: `dev#<8 hex of the HMAC>`, the funder's public address. */
  label: string;
  accounts: number;
  /** Its accounts, at most CROWD_LIST of them (sorted). */
  userIds: string[];
}

/** Accounts a crowd flag lists (the rest are counted). */
export const CROWD_LIST = 1_000;

/** Marks of `kind` shared by more than INTEGRITY.CROWD.REVIEW_FROM accounts (each with ≥ minDays days on it). */
export async function markCrowds(db: Pick<Db, "execute">, kind: "dev" | "visitor", minDays: number, since: Date): Promise<Crowd[]> {
  const r = await db.execute<{ hash: string; n: number; users: string[] }>(sql`
    with d as (
      select user_id, hash, salt from session_marks
      where kind = ${kind} and day >= ${utcDay(since)}::date
      group by user_id, hash, salt having count(distinct day) >= ${minDays}
    )
    select hash, count(*)::int as n, (array_agg(user_id::text order by user_id))[1:${CROWD_LIST}] as users
    from d group by hash, salt having count(*) > ${INTEGRITY.CROWD.REVIEW_FROM}`);
  return r.rows.map((x) => ({ kind, label: `${kind}#${x.hash.slice(0, 8)}`, accounts: Number(x.n), userIds: x.users }));
}
