/**
 * Channels and who may use them (docs/HEX_WORLD.md §11.1, §11.4): Global `g:<world>` (everyone reads,
 * guests included; writes — registered accounts ≥ 24 h old with level ≥ 3, or verified), Guild
 * `guild:<id>` (members), Party `party:<id>` (the party), the feed `sys:<world>` (everyone reads, only W
 * writes). A chat context — the account's channels, its write state and blocks — is one query, cached per
 * process for CHAT.CACHE.CHANNELS_MS (poll.ts), dropped at once on the account's own block / unblock.
 *
 * World: until WP-7 brings `users.world_server` and `world_servers`, there is one server, CHAT_WORLD
 * (env SPOILS_WORLD_ID, default `eu1`); chatWorldOf / chatWorlds are the two places WP-7 replaces.
 */
import { sql, type SQL } from "drizzle-orm";
import { CHAT, chatChannelKey, parseChatChannel, type ChatChannelKind, type GuildRole } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { seasonNow } from "../season/config";
import { verifiedSql } from "../season/verified";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

/** The one server before WP-7 (env SPOILS_WORLD_ID, default "eu1"). */
export function chatWorld(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const w = env.SPOILS_WORLD_ID?.trim().toLowerCase();
  return w && /^[a-z0-9-]{1,16}$/.test(w) ? w : "eu1";
}

/** Every server's id (feed lines of `allServers` kinds go to all). WP-7: read world_servers. */
export function chatWorlds(): string[] {
  return [chatWorld()];
}

/** Sanctions of the chat in force now (WP-13's user_sanctions; chat_scope from 040). */
export interface ChatRestrictions {
  ban: { id: number; until: number | null } | null;
  mutes: Array<{ id: number; until: number | null; scope: "g" | "guild" | "party" | null }>;
  shadow: boolean;
  /** The auto hide after reports (CHAT.AUTO.HIDE_MS): new lines are hidden pending review too. */
  hide: boolean;
  reportsIgnored: boolean;
}

export const NO_RESTRICTIONS: ChatRestrictions = { ban: null, mutes: [], shadow: false, hide: false, reportsIgnored: false };

export interface ChatContext {
  userId: string;
  nickname: string;
  guest: boolean;
  admin: boolean;
  world: string;
  channels: { global: string; feed: string; guild: string | null; party: string | null };
  guildId: string | null;
  tag: string | null;
  guildRole: GuildRole | null;
  partyId: string | null;
  level: number;
  createdAt: number;
  verified: boolean;
  feedHideName: boolean;
  restrictions: ChatRestrictions;
  blocked: Set<string>;
  loadedAt: number;
}

type SanctionRow = { id: string; kind: string; until: Date | string | null; chat_scope: string | null };

/** Chat sanctions in force from rows of user_sanctions (any order). */
export function restrictionsOf(rows: readonly SanctionRow[], now: number): ChatRestrictions {
  const out: ChatRestrictions = { ban: null, mutes: [], shadow: false, hide: false, reportsIgnored: false };
  for (const r of rows) {
    const until = r.until ? new Date(r.until).getTime() : null;
    if (until !== null && until <= now) continue;
    const id = Number(r.id);
    switch (r.kind) {
      case "chat_ban":
        if (!out.ban || (out.ban.until !== null && (until === null || until > out.ban.until))) out.ban = { id, until };
        break;
      case "chat_mute":
        out.mutes.push({ id, until, scope: (r.chat_scope as "g" | "guild" | "party" | null) ?? null });
        break;
      case "chat_shadow":
        out.shadow = true;
        break;
      case "chat_hide":
        out.hide = true;
        break;
      case "reports_ignored":
        out.reportsIgnored = true;
        break;
    }
  }
  return out;
}

/** The sanction that keeps the account from writing in a channel of `kind` (the one lasting longest), or null. */
export function muteFor(r: ChatRestrictions, kind: ChatChannelKind): { id: number; until: number | null; kind: "chat_ban" | "chat_mute" } | null {
  if (r.ban) return { id: r.ban.id, until: r.ban.until, kind: "chat_ban" };
  const scope = kind === "global" ? "g" : kind;
  let best: { id: number; until: number | null } | null = null;
  for (const m of r.mutes) {
    if (m.scope !== null && m.scope !== scope) continue;
    if (!best || best.until !== null && (m.until === null || m.until > best.until)) best = m;
  }
  return best ? { id: best.id, until: best.until, kind: "chat_mute" } : null;
}

export const CHAT_SANCTION_KINDS = ["chat_ban", "chat_mute", "chat_shadow", "chat_hide", "reports_ignored"] as const;

/** The chat sanctions of an account in force now. */
export async function loadRestrictions(q: Q, userId: string, now: number): Promise<ChatRestrictions> {
  const r = await q.execute<SanctionRow>(sql`
    select id::text as id, kind, until, chat_scope from user_sanctions
    where user_id = ${userId}::uuid and revoked_at is null and (until is null or until > ${new Date(now)})
      and kind in (${sql.join(CHAT_SANCTION_KINDS.map((k) => sql`${k}`), sql`, `)})`);
  return restrictionsOf(r.rows, now);
}

type ContextRow = {
  nickname: string;
  level: number;
  created_at: Date | string;
  role: string | null;
  feed_hide_name: boolean;
  guild_id: string | null;
  tag: string | null;
  guild_role: GuildRole | null;
  party_id: string | null;
  verified: boolean;
  sanctions: SanctionRow[] | null;
  blocked: string[] | null;
};

/**
 * The chat context of an account: its channels (the guild only while it stands; the party it is in), its
 * level, age, pass and role, chat sanctions and blocks. A guest reads Global and the feed and writes nowhere.
 */
export async function loadChatContext(
  q: Q,
  who: { userId: string; nickname: string; guest: boolean },
  now: number,
  world: string = chatWorld(),
): Promise<ChatContext> {
  const userId = who.userId.toLowerCase();
  const base = {
    userId,
    nickname: who.nickname,
    world,
    loadedAt: now,
  };
  const pub = { global: chatChannelKey("global", world), feed: chatChannelKey("feed", world) };
  if (who.guest) {
    return {
      ...base,
      guest: true,
      admin: false,
      channels: { ...pub, guild: null, party: null },
      guildId: null,
      tag: null,
      guildRole: null,
      partyId: null,
      level: 0,
      createdAt: now,
      verified: false,
      feedHideName: false,
      restrictions: NO_RESTRICTIONS,
      blocked: new Set(),
    };
  }
  const season = await seasonNow(q, now);
  const r = await q.execute<ContextRow>(sql`
    select u.nickname, u.level, u.created_at, u.role, u.feed_hide_name,
      g.id::text as guild_id, g.tag, gm.role as guild_role, pm.party_id::text as party_id,
      ${verifiedSql(sql`u.id`, season.id)} as verified,
      (select json_agg(json_build_object('id', s.id::text, 'kind', s.kind, 'until', s.until, 'chat_scope', s.chat_scope))
         from user_sanctions s where s.user_id = u.id and s.revoked_at is null and (s.until is null or s.until > ${new Date(now)})
           and s.kind in (${sql.join(CHAT_SANCTION_KINDS.map((k) => sql`${k}`), sql`, `)})) as sanctions,
      (select array_agg(b.blocked_id::text) from user_blocks b where b.user_id = u.id) as blocked
    from users u
    left join guild_members gm on gm.user_id = u.id
    left join guilds g on g.id = gm.guild_id and g.disbanded_at is null
    left join party_members pm on pm.user_id = u.id
    where u.id = ${userId}::uuid`);
  const x = r.rows[0];
  return {
    ...base,
    nickname: x?.nickname ?? who.nickname,
    guest: false,
    admin: x?.role === "admin",
    channels: {
      ...pub,
      guild: x?.guild_id ? chatChannelKey("guild", x.guild_id) : null,
      party: x?.party_id ? chatChannelKey("party", x.party_id) : null,
    },
    guildId: x?.guild_id ?? null,
    tag: x?.tag ?? null,
    guildRole: x?.guild_id ? (x.guild_role ?? null) : null,
    partyId: x?.party_id ?? null,
    level: Number(x?.level ?? 0),
    createdAt: x ? new Date(x.created_at).getTime() : now,
    verified: Boolean(x?.verified),
    feedHideName: Boolean(x?.feed_hide_name),
    restrictions: restrictionsOf(x?.sanctions ?? [], now),
    blocked: new Set((x?.blocked ?? []).map((b) => b.toLowerCase())),
  };
}

/** The channels a context reads, in tab order (Global, Guild, Party, Feed). */
export function readableChannels(c: ChatContext): string[] {
  return [c.channels.global, c.channels.guild, c.channels.party, c.channels.feed].filter((x): x is string => Boolean(x));
}

export function canRead(c: ChatContext, channel: string): boolean {
  return readableChannels(c).includes(channel);
}

/** Global write rule (HW §11.4): (account ≥ 24 h AND level ≥ 3) OR verified; admins always. */
export function globalUnlocked(c: Pick<ChatContext, "createdAt" | "level" | "verified" | "admin">, now: number): boolean {
  if (c.admin || c.verified) return true;
  return now - c.createdAt >= CHAT.GLOBAL_WRITE.ACCOUNT_AGE_MS && c.level >= CHAT.GLOBAL_WRITE.MIN_LEVEL;
}

export type WriteBlock = "guest" | "readonly" | "no_channel" | "banned" | "muted" | "locked_new" | "locked";
export type WriteState = { ok: true } | { ok: false; why: WriteBlock; until?: number | null; sanctionId?: number };

/** Settings of a channel the write state needs (chat_channel_settings). */
export interface ChannelSettings {
  slowMs: number;
  locked: boolean;
  autoSlowMs: number;
}
export const NO_SETTINGS: ChannelSettings = { slowMs: 0, locked: false, autoSlowMs: 0 };

/** Whether the context writes in `channel` now, and why not. */
export function writeState(c: ChatContext, channel: string, settings: ChannelSettings, now: number): WriteState {
  if (c.guest) return { ok: false, why: "guest" };
  const p = parseChatChannel(channel);
  if (!p || !canRead(c, channel)) return { ok: false, why: "no_channel" };
  if (p.kind === "feed") return { ok: false, why: "readonly" };
  const mute = muteFor(c.restrictions, p.kind);
  if (mute) return { ok: false, why: mute.kind === "chat_ban" ? "banned" : "muted", until: mute.until, sanctionId: mute.id };
  if (p.kind === "global" && !globalUnlocked(c, now)) return { ok: false, why: "locked_new" };
  if (settings.locked && !c.admin) return { ok: false, why: "locked" };
  return { ok: true };
}

/** The gap between two own lines in `channel`: the kind's gap, raised by the admin's or the auto slow mode. */
export function effectiveGapMs(kind: Exclude<ChatChannelKind, "feed">, s: ChannelSettings): number {
  return Math.max(CHAT.CHANNELS[kind].gapMs, s.slowMs, kind === "global" ? s.autoSlowMs : 0);
}

/** The slow mode shown over the input (slowModeLabel): the admin's or the auto one, 0 — off. */
export function slowModeMs(kind: ChatChannelKind, s: ChannelSettings): number {
  return Math.max(s.slowMs, kind === "global" ? s.autoSlowMs : 0);
}

type SettingsRow = { slow_ms: number; locked: boolean; auto_slow_ms: number };

export async function loadSettings(q: Q, channel: string): Promise<ChannelSettings> {
  const r = await q.execute<SettingsRow>(sql`select slow_ms, locked, auto_slow_ms from chat_channel_settings where channel = ${channel}`);
  const x = r.rows[0];
  return x ? { slowMs: Number(x.slow_ms), locked: Boolean(x.locked), autoSlowMs: Number(x.auto_slow_ms) } : NO_SETTINGS;
}

// ---------------------------------------------------------------- unread badges (PartyStateDto.chat)

/** Unread counts stop at BADGE_CAP + 1, which a badge shows as "99+" (chatBadgeText). */
export const BADGE_CAP = CHAT.UI.BADGE_CAP;

/**
 * SQL count of the unread guild lines of a member (`member` — a guild_members row alias with user_id,
 * guild_id, chat_seen_id — the channel's newest line id when they joined): others' messages (not system
 * lines) after the member's cursor and after they joined, not from accounts
 * they blocked, not shadowed, deleted or for someone else. lib/guild/guild.ts uses it for the guild dot.
 */
export function guildUnreadSql(member: SQL): SQL {
  return sql`(select count(*)::int from (select 1 from chat_messages c
      where c.channel = 'guild:' || ${member}.guild_id::text
        and c.id > greatest(${member}.chat_seen_id,
          coalesce((select k.last_read_id from chat_cursors k where k.user_id = ${member}.user_id and k.channel = c.channel), 0))
        and c.kind = 'msg' and c.state in ('ok', 'hidden')
        and c.user_id is distinct from ${member}.user_id and c.to_user is null
        and not exists (select 1 from user_blocks b where b.user_id = ${member}.user_id and b.blocked_id = c.user_id)
      limit ${BADGE_CAP + 1}) u)`;
}

export interface ChatBadgesDto {
  /** Each count stops at BADGE_CAP + 1: chatBadgeText shows that as "99+". */
  guild: number;
  party: number;
  /**
   * Lines @mentioning the account after its cursor of their channel, in the channels it reads now: the Global of
   * its server, its guild (lines since it joined) and its party (since it joined). A mention in a guild or party it
   * has left would never clear (markRead moves only the cursors of channels it reads), so it is not counted.
   */
  mentions: number;
}

/** The unread badges of `/api/party` (HW §11.2): guild and party lines, mentions. */
export async function chatBadges(q: Q, userId: string, now: number, world: string = chatWorld()): Promise<ChatBadgesDto> {
  const me = userId.toLowerCase();
  const r = await q.execute<{ guild: number | null; party: number | null; mentions: number | null }>(sql`
    select
      (select ${guildUnreadSql(sql`gm`)} from guild_members gm join guilds g on g.id = gm.guild_id and g.disbanded_at is null
        where gm.user_id = ${me}::uuid) as guild,
      (select (select count(*)::int from (select 1 from chat_messages c
          where c.channel = 'party:' || pm.party_id::text
            and c.id > coalesce((select k.last_read_id from chat_cursors k where k.user_id = pm.user_id and k.channel = c.channel), 0)
            and c.created_at >= pm.joined_at and c.kind = 'msg' and c.state in ('ok', 'hidden') and c.user_id is distinct from pm.user_id and c.to_user is null
            and not exists (select 1 from user_blocks b where b.user_id = pm.user_id and b.blocked_id = c.user_id)
          limit ${BADGE_CAP + 1}) u)
        from party_members pm where pm.user_id = ${me}::uuid) as party,
      (select count(*)::int from (select 1 from chat_messages c
          where c.mentions @> array[${me}]::uuid[] and c.created_at > ${new Date(now - CHAT.CHANNELS.global.keepMs)}
            and c.state in ('ok', 'hidden') and c.user_id is distinct from ${me}::uuid
            and c.id > coalesce((select k.last_read_id from chat_cursors k where k.user_id = ${me}::uuid and k.channel = c.channel), 0)
            and not exists (select 1 from user_blocks b where b.user_id = ${me}::uuid and b.blocked_id = c.user_id)
            and (c.channel = ${chatChannelKey("global", world)}
              or exists (select 1 from guild_members gm join guilds g on g.id = gm.guild_id and g.disbanded_at is null
                where gm.user_id = ${me}::uuid and c.channel = 'guild:' || gm.guild_id::text and c.id > gm.chat_seen_id)
              or exists (select 1 from party_members pm
                where pm.user_id = ${me}::uuid and c.channel = 'party:' || pm.party_id::text and c.created_at >= pm.joined_at))
          limit ${BADGE_CAP + 1}) u) as mentions`);
  const x = r.rows[0];
  // The queries stop at BADGE_CAP + 1: the badge then reads "99+" (chatBadgeText), not a flat 99.
  const cap = (n: number | null | undefined) => Math.min(BADGE_CAP + 1, Number(n ?? 0));
  return { guild: cap(x?.guild), party: cap(x?.party), mentions: cap(x?.mentions) };
}

/** The account read `channel` up to line `id` (the open tab's newest line): the cursor only moves forward. */
export async function markRead(q: Q, userId: string, channel: string, id: number, now: number): Promise<void> {
  if (!Number.isSafeInteger(id) || id <= 0 || !parseChatChannel(channel)) return;
  await q.execute(sql`
    insert into chat_cursors (user_id, channel, last_read_id, updated_at)
    values (${userId}::uuid, ${channel}, ${id}, ${new Date(now)})
    on conflict (user_id, channel) do update set last_read_id = greatest(chat_cursors.last_read_id, excluded.last_read_id),
      updated_at = excluded.updated_at
    where chat_cursors.last_read_id < excluded.last_read_id`);
}
