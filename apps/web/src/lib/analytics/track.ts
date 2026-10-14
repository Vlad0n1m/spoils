import { after } from "next/server";
import { cookies, headers } from "next/headers";
import { sql } from "drizzle-orm";
import { db as appDb } from "../../db/client";
import type { Db } from "../inventory/db";
import { detectPlatform, isBotUserAgent, parseVisitorId, type CleanVisit } from "./platform";
import { ACTIVITY_WINDOW_MS, WriteThrottle } from "./throttle";
import { trackMarks } from "../integrity/track-marks";
import { PLATFORM_COOKIE, VISITOR_COOKIE, type Platform, type StoredFunnelStep } from "./types";

/**
 * Player analytics writes (migration 027; Vlad 13.10). First-party only: an actor id (users.id or
 * guest session id), the anonymous `sv` visitor id, the platform, UTC days; never an IP or an email.
 * Every write runs after the response (next/server after()) and only logs on failure, so analytics
 * can neither slow down nor break a game request. PLAYER_ANALYTICS=off turns all of it off.
 *
 * The write* functions take the database and plain values (tests call them on extract_test); the
 * track* ones bind them to the current request.
 */

export interface AnalyticsActor {
  userId: string;
  guest: boolean;
}

const enabled = () => process.env.PLAYER_ANALYTICS?.trim().toLowerCase() !== "off";
const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

/** player_origin row of an actor, attribution copied from its visitor; no-op when it exists. */
function originInsert(actorId: string, guest: boolean, platform: Platform, visitorId: string | null, now: Date) {
  return sql`
    insert into player_origin (actor_id, first_at, source, guest, visitor_id, referrer_host, utm_source, utm_medium, utm_campaign, landing_path)
    select ${actorId}::uuid, ${now}, ${platform}, ${guest}, ${visitorId}::uuid,
      v.referrer_host, v.utm_source, v.utm_medium, v.utm_campaign, v.landing_path
    from (select 1) one left join visitors v on v.visitor_id = ${visitorId}::uuid
    on conflict (actor_id) do nothing`;
}

/** One active (actor, UTC day, platform) and the actor's origin if it has none yet. One round trip. */
export async function writeActivity(
  db: Pick<Db, "execute">,
  a: AnalyticsActor & { platform: Platform; visitorId: string | null; now?: Date },
): Promise<void> {
  const now = a.now ?? new Date();
  await db.execute(sql`
    with act as (
      insert into activity_days (actor_id, day, source, guest, first_at, last_at, hits)
      values (${a.userId}::uuid, ${utcDay(now)}::date, ${a.platform}, ${a.guest}, ${now}, ${now}, 1)
      on conflict (actor_id, day, source) do update
        set last_at = greatest(activity_days.last_at, excluded.last_at), hits = activity_days.hits + 1
      returning 1
    )
    ${originInsert(a.userId, a.guest, a.platform, a.visitorId, now)}`);
}

/** Stored funnel steps of one subject, each once (the first time wins). */
export async function writeFunnel(
  db: Pick<Db, "execute">,
  subjectId: string,
  steps: readonly StoredFunnelStep[],
  platform: Platform | null,
  now = new Date(),
): Promise<void> {
  if (!steps.length) return;
  await db.execute(sql`
    insert into funnel_events (subject_id, step, at, source)
    values ${sql.join(steps.map((s) => sql`(${subjectId}::uuid, ${s}, ${now}, ${platform})`), sql`, `)}
    on conflict (subject_id, step) do nothing`);
}

/**
 * A session was created (guest, sign-up, sign-in, iDos sign-in): the actor's origin (linked to the
 * visitor cookie, so the landing steps join), the `session` step and, for a new account, `registered`.
 */
export async function writeSession(
  db: Pick<Db, "execute">,
  a: AnalyticsActor & { platform: Platform; visitorId: string | null; registered: boolean; now?: Date },
): Promise<void> {
  const now = a.now ?? new Date();
  const steps: StoredFunnelStep[] = a.registered ? ["session", "registered"] : ["session"];
  await db.execute(sql`
    with o as (${originInsert(a.userId, a.guest, a.platform, a.visitorId, now)} returning 1)
    insert into funnel_events (subject_id, step, at, source)
    values ${sql.join(steps.map((s) => sql`(${a.userId}::uuid, ${s}, ${now}, ${a.platform})`), sql`, `)}
    on conflict (subject_id, step) do nothing`);
}

/**
 * A fresh world entry: `map_join` the first time, `second_raid` the next time. An account registered
 * from a guest (users.guest_origin) whose guest already joined gets `second_raid` on its first join.
 */
export async function writeMapJoin(db: Pick<Db, "execute">, actorId: string, platform: Platform, now = new Date()): Promise<void> {
  await db.execute(sql`
    with j as (
      insert into funnel_events (subject_id, step, at, source)
      values (${actorId}::uuid, 'map_join', ${now}, ${platform})
      on conflict (subject_id, step) do nothing
      returning 1
    )
    insert into funnel_events (subject_id, step, at, source)
    select ${actorId}::uuid, 'second_raid', ${now}, ${platform}
    where not exists (select 1 from j)
      or exists (
        select 1 from users u join funnel_events f on f.subject_id = u.guest_origin and f.step = 'map_join'
        where u.id = ${actorId}::uuid)
    on conflict (subject_id, step) do nothing`);
}

/** A settled raid exit (server to server, no client request): first raid end / first extraction. */
export async function writeRaidEnd(db: Pick<Db, "execute">, actorId: string, exit: string, now = new Date()): Promise<void> {
  const steps: StoredFunnelStep[] = exit === "extract" ? ["first_raid_end", "first_extract"] : ["first_raid_end"];
  await db.execute(sql`
    insert into funnel_events (subject_id, step, at, source)
    select ${actorId}::uuid, s.step, ${now}, (select o.source from player_origin o where o.actor_id = ${actorId}::uuid)
    from (values ${sql.join(steps.map((s) => sql`(${s})`), sql`, `)}) as s(step)
    on conflict (subject_id, step) do nothing`);
}

/** The visitor's first-touch row and, when the beacon names one, its funnel step. */
export async function writeVisit(
  db: Pick<Db, "execute">,
  a: { visitorId: string; platform: Platform; visit: CleanVisit; now?: Date },
): Promise<void> {
  const now = a.now ?? new Date();
  const v = a.visit;
  await db.execute(sql`
    insert into visitors (visitor_id, first_at, source, referrer_host, utm_source, utm_medium, utm_campaign, landing_path)
    values (${a.visitorId}::uuid, ${now}, ${a.platform}, ${v.referrerHost}, ${v.utmSource}, ${v.utmMedium}, ${v.utmCampaign}, ${v.landingPath})
    on conflict (visitor_id) do nothing`);
  if (v.step) await writeFunnel(db, a.visitorId, [v.step], a.platform, now);
}

// ------------------------------------------------------------------------- bound to the request

export interface RequestSignals {
  platform: Platform;
  visitorId: string | null;
  bot: boolean;
}

/** Platform, visitor cookie and bot verdict of the current request (route handlers only). */
export async function requestSignals(): Promise<RequestSignals> {
  const h = await headers();
  const c = await cookies();
  const userAgent = h.get("user-agent");
  return {
    platform: detectPlatform({
      userAgent,
      authorization: h.get("authorization"),
      origin: h.get("origin"),
      referer: h.get("referer"),
      hint: c.get(PLATFORM_COOKIE)?.value,
    }),
    visitorId: parseVisitorId(c.get(VISITOR_COOKIE)?.value),
    bot: isBotUserAgent(userAgent),
  };
}

/** Runs `fn` after the response; a failure only logs. */
function later(label: string, fn: () => Promise<void>): void {
  after(async () => {
    try {
      await fn();
    } catch (e) {
      console.error(`[analytics] ${label} failed`, e);
    }
  });
}

const activityThrottle = new WriteThrottle(ACTIVITY_WINDOW_MS);

/** The lobby loaded / PLAY was pressed: an active day (throttled per actor, day and platform). */
export async function trackActivity(actor: AnalyticsActor, signals?: RequestSignals): Promise<void> {
  if (!enabled()) return;
  const s = signals ?? (await requestSignals());
  if (s.bot) return;
  // WP-13 (GS §8.2): the network and visitor marks of a registered account (off without INTEGRITY_HASH_SECRET).
  if (!actor.guest) await trackMarks(actor.userId);
  if (!activityThrottle.take(`${actor.userId}|${utcDay(new Date())}|${s.platform}`)) return;
  later("activity", () => writeActivity(appDb, { ...actor, platform: s.platform, visitorId: s.visitorId }));
}

/** A session was just created for `actor` (`registered`: a new account). */
export async function trackSession(actor: AnalyticsActor, registered: boolean): Promise<void> {
  if (!enabled()) return;
  const s = await requestSignals();
  if (s.bot) return;
  later("session", () => writeSession(appDb, { ...actor, registered, platform: s.platform, visitorId: s.visitorId }));
}

/** A fresh world entry was minted for `actor` (also an active day). */
export async function trackMapJoin(actor: AnalyticsActor): Promise<void> {
  if (!enabled()) return;
  const s = await requestSignals();
  await trackActivity(actor, s);
  if (s.bot) return;
  later("map_join", () => writeMapJoin(appDb, actor.userId, s.platform));
}

/** A raid exit was settled for `userId` (game server → web). */
export function trackRaidEnd(userId: string, exit: string): void {
  if (!enabled()) return;
  later("raid_end", () => writeRaidEnd(appDb, userId, exit));
}
