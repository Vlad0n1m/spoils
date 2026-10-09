/**
 * The iDos → main player import itself (CLI: scripts/migrate-idos-db.ts). Reads the iDos database in
 * one REPEATABLE READ read-only snapshot and writes main in ONE transaction (rolled back on --dry-run,
 * so a dry run prints exactly what a real run would do). Raw SQL with explicit column lists, so
 * columns main has and iDos lacks (migration 020+) keep their defaults.
 */
import pg from "pg";
import { CR } from "@extract/shared";
import {
  CREDIT_REASON,
  IMPORT_EVENT_REASON,
  IMPORT_EVENT_REF,
  creditEntry,
  dbKey,
  keepFriendships,
  planItem,
  planUsers,
  type MainUserRef,
  type SkippedUser,
  type SrcItem,
  type SrcUser,
} from "./transform";

// `date` columns as their text (YYYY-MM-DD): a JS Date would round-trip through the local time zone.
pg.types.setTypeParser(1082, (v: string) => v);

type Row = Record<string, unknown>;

export interface ImportOptions {
  sourceUrl: string;
  targetUrl: string;
  dryRun: boolean;
  /** Main's deposit address for a user id (lib/keypair deriveDepositPubkey with main's MASTER_SEED_HEX). */
  deriveDeposit: (userId: string) => string;
  now?: Date;
}

export interface ImportSummary {
  dryRun: boolean;
  sourceUsers: number;
  imported: Record<string, number>;
  skipped: SkippedUser[];
  renamed: { id: string; from: string; to: string }[];
  itemsReturnedFromRaid: number;
  itemsUnlisted: number;
  chainAssetsCleared: number;
  moneyDropped: { id: string; nickname: string; balanceCents: string }[];
  walletsDropped: { id: string; nickname: string }[];
  seekerClaimsDropped: number;
  /** Source items not imported, by reason (state or owner_not_imported). */
  itemsDropped: Record<string, number>;
  /** Source rows of tables that are never imported. */
  tablesDropped: Record<string, number>;
  /** Source rows of imported tables that were left out (other users, replaced journals). */
  rowsLeftOut: Record<string, number>;
}

/** Tables never imported (world / raid / market / chain / ops state); counted for the summary. */
const DROPPED_TABLES = [
  "raids", "raid_entries", "raid_exits", "loadouts", "listings", "trades", "money_ledger", "pvp_kills",
  "dog_tag_payouts", "match_results", "matches", "match_participants", "match_instant_payouts",
  "economy_params", "economy_daily", "chain_events", "onchain_ops", "replays", "replay_chunks",
  "parties", "party_members", "party_invites", "party_drops", "user_presence", "wallet_link_nonces",
  "seeker_checks", "deposits", "withdrawals", "admin_audit", "invariant_runs",
];

const LOCK_KEY = 727_020; // pg_advisory_xact_lock: one import at a time on main

async function insertRows(c: pg.PoolClient, table: string, cols: readonly string[], rows: readonly unknown[][]): Promise<number> {
  if (rows.length === 0) return 0;
  const per = Math.max(1, Math.floor(30_000 / cols.length));
  for (let i = 0; i < rows.length; i += per) {
    const chunk = rows.slice(i, i + per);
    const params: unknown[] = [];
    const values = chunk.map((r) => `(${r.map((v) => (params.push(v), `$${params.length}`)).join(", ")})`);
    await c.query(`insert into ${table} (${cols.join(", ")}) values ${values.join(", ")}`, params);
  }
  return rows.length;
}

/** Copies `cols` of the source rows as they are (jsonb columns re-serialized). */
async function copyRows(c: pg.PoolClient, table: string, cols: readonly string[], rows: readonly Row[], jsonCols: readonly string[] = []) {
  return insertRows(
    c,
    table,
    cols,
    rows.map((r) => cols.map((k) => (jsonCols.includes(k) && r[k] != null ? JSON.stringify(r[k]) : r[k]))),
  );
}

async function sameServer(src: pg.PoolClient, dst: pg.PoolClient): Promise<boolean> {
  const q = `select current_database() as db, coalesce(inet_server_addr()::text, 'local') as addr, coalesce(inet_server_port(), 0) as port`;
  const [a, b] = await Promise.all([src.query(q), dst.query(q)]);
  const [x, y] = [a.rows[0], b.rows[0]];
  if (x.db !== y.db || x.addr !== y.addr || x.port !== y.port) return false;
  // Same name/address: tell the clusters apart by system identifier when we may read it.
  try {
    const sid = `select system_identifier::text as s from pg_control_system()`;
    const [p, r] = await Promise.all([src.query(sid), dst.query(sid)]);
    return p.rows[0].s === r.rows[0].s;
  } catch {
    return true;
  }
}

export async function runImport(opts: ImportOptions): Promise<ImportSummary> {
  if (dbKey(opts.sourceUrl) === dbKey(opts.targetUrl)) throw new Error("SOURCE_DATABASE_URL and DATABASE_URL point at the same database");
  const now = opts.now ?? new Date();
  const srcPool = new pg.Pool({ connectionString: opts.sourceUrl, max: 1 });
  const dstPool = new pg.Pool({ connectionString: opts.targetUrl, max: 1 });
  const src = await srcPool.connect();
  const dst = await dstPool.connect();
  try {
    if (await sameServer(src, dst)) throw new Error("source and target are the same database (same server, name and cluster)");
    await src.query("begin isolation level repeatable read read only");
    await dst.query("begin");
    await dst.query("select pg_advisory_xact_lock($1)", [LOCK_KEY]);

    const s: ImportSummary = {
      dryRun: opts.dryRun,
      sourceUsers: 0,
      imported: {},
      skipped: [],
      renamed: [],
      itemsReturnedFromRaid: 0,
      itemsUnlisted: 0,
      chainAssetsCleared: 0,
      moneyDropped: [],
      walletsDropped: [],
      seekerClaimsDropped: 0,
      itemsDropped: {},
      tablesDropped: {},
      rowsLeftOut: {},
    };
    const add = (k: string, n: number) => (s.imported[k] = (s.imported[k] ?? 0) + n);

    // ---------------------------------------------------------------- users
    const srcUsers = (
      await src.query<SrcUser & Row>(`select id, email, password_hash, nickname, balance_cents::text, credits::text, xp, level,
          matches_played, starter_claimed_at, wallet_pubkey, wallet_linked_at, title, name_color, badge_frame, skin,
          idos_user_id, created_at
        from users order by created_at, id`)
    ).rows;
    s.sourceUsers = srcUsers.length;
    const mainUsers = (
      await dst.query<MainUserRef>(`select id::text, nickname, email, idos_user_id, wallet_pubkey from users for share`)
    ).rows;
    const plan = planUsers(srcUsers, mainUsers);
    s.skipped = plan.skipped;
    const ids = plan.import.map((p) => p.src.id);
    const idSet = new Set(ids);

    const userCols = [
      "id", "email", "password_hash", "nickname", "balance_cents", "deposit_address", "credits", "xp", "level",
      "matches_played", "starter_claimed_at", "wallet_pubkey", "wallet_linked_at", "title", "name_color", "badge_frame",
      "skin", "idos_user_id", "created_at",
    ];
    const userRows: unknown[][] = [];
    const ledgerRows: unknown[][] = [];
    for (const p of plan.import) {
      const u = p.src as SrcUser & Row;
      if (p.renamedFrom) s.renamed.push({ id: u.id, from: p.renamedFrom, to: p.nickname });
      if (p.moneyDroppedCents) s.moneyDropped.push({ id: u.id, nickname: u.nickname, balanceCents: p.moneyDroppedCents });
      if (p.walletDropped) s.walletsDropped.push({ id: u.id, nickname: u.nickname });
      const credits = Number(u.credits);
      userRows.push([
        u.id, u.email, u.password_hash, p.nickname, "0", opts.deriveDeposit(u.id), credits, u.xp, u.level,
        u.matches_played, u.starter_claimed_at, p.walletDropped ? null : u.wallet_pubkey,
        p.walletDropped ? null : u.wallet_linked_at, u.title, u.name_color, u.badge_frame, u.skin, u.idos_user_id, u.created_at,
      ]);
      const ce = creditEntry(credits, CR.START_BALANCE);
      if (ce) ledgerRows.push([u.id, ce.delta, CREDIT_REASON, u.id, ce.balanceAfter, now]);
    }
    add("users", await insertRows(dst, "users", userCols, userRows));
    add("credit_ledger", await insertRows(dst, "credit_ledger", ["user_id", "delta", "reason", "ref_id", "balance_after", "at"], ledgerRows));
    const srcLedger = await src.query<{ n: number }>(`select count(*)::int as n from credit_ledger`);
    s.rowsLeftOut.credit_ledger = Number(srcLedger.rows[0]!.n);

    // ---------------------------------------------------------------- items + journal
    const srcItems = (
      await src.query<SrcItem & Row>(`select id::text, def_id, rarity, durability, max_durability, state::text, owner_id::text,
          match_id::text, loadout_id::text, origin::text, bound, lock_raids, version, chain_asset, created_at
        from items order by created_at, id`)
    ).rows;
    const itemCols = [
      "id", "def_id", "rarity", "durability", "max_durability", "state", "owner_id", "match_id", "loadout_id", "origin",
      "bound", "lock_raids", "version", "chain_asset", "created_at", "updated_at",
    ];
    const itemRows: unknown[][] = [];
    const finalEvents: unknown[][] = [];
    const itemIds: string[] = [];
    for (const it of srcItems) {
      const ip = planItem(it, idSet);
      if (ip.action === "drop") {
        s.itemsDropped[ip.reason] = (s.itemsDropped[ip.reason] ?? 0) + 1;
        continue;
      }
      if (ip.returnedFromRaid) s.itemsReturnedFromRaid++;
      if (ip.unlisted) s.itemsUnlisted++;
      if (ip.chainAssetDropped) s.chainAssetsCleared++;
      itemIds.push(it.id);
      itemRows.push([
        it.id, it.def_id, it.rarity, it.durability, it.max_durability, "in_stash", ip.ownerId, null, null, it.origin,
        it.bound, it.lock_raids, Number(it.version) + 1, null, it.created_at, now,
      ]);
      finalEvents.push([it.id, ip.fromState, "in_stash", ip.fromOwner, ip.ownerId, null, IMPORT_EVENT_REASON, IMPORT_EVENT_REF, it.durability, now]);
    }
    add("items", await insertRows(dst, "items", itemCols, itemRows));
    // History first (source id order → new ids keep the order), then the import row, so the last
    // item_events row of each item is in_stash / its owner (item_journal, state_counts).
    const evCols = ["item_id", "from_state", "to_state", "from_owner", "to_owner", "match_id", "reason", "ref_id", "durability", "at"];
    const history = (
      await src.query<Row>(`select ${evCols.join(", ")} from item_events where item_id = any($1::uuid[]) order by id`, [itemIds])
    ).rows;
    add("item_events (history)", await copyRows(dst, "item_events", evCols, history));
    add("item_events (import)", await insertRows(dst, "item_events", evCols, finalEvents));
    const allEv = await src.query<{ n: number }>(`select count(*)::int as n from item_events`);
    s.rowsLeftOut.item_events = Number(allEv.rows[0]!.n) - history.length;

    // ---------------------------------------------------------------- per-user tables
    const byUser = async (table: string, cols: readonly string[], opt: { json?: string[]; userCol?: string; order?: string } = {}) => {
      const userCol = opt.userCol ?? "user_id";
      const rows = (
        await src.query<Row>(`select ${cols.join(", ")} from ${table} where ${userCol} = any($1::uuid[])${opt.order ? ` order by ${opt.order}` : ""}`, [ids])
      ).rows;
      add(table, await copyRows(dst, table, cols, rows, opt.json));
      const total = await src.query<{ n: number }>(`select count(*)::int as n from ${table}`);
      const left = Number(total.rows[0]!.n) - rows.length;
      if (left > 0) s.rowsLeftOut[table] = left;
    };
    await byUser("stash_stacks", ["user_id", "def_id", "qty"]);
    await byUser("loadout_drafts", ["user_id", "entries", "updated_at"], { json: ["entries"] });
    await byUser("pass_unlocks", ["user_id", "reward_id", "source", "at"]);
    await byUser("pass_ap_log", ["user_id", "source", "task", "period", "ap", "ref", "at"], { order: "id" });
    await byUser("pass_weekly", ["user_id", "slot", "week", "quest_id", "need", "progress", "done_at", "updated_at"]);
    await byUser("quest_slots", ["user_id", "slot", "quest_id", "need", "xp", "progress", "issued_day", "done_day", "rerolled_day", "updated_at"]);
    await byUser("quest_log", ["user_id", "day", "slot", "quest_id", "xp", "entry_id", "at"], { order: "id" });
    await byUser("alpha_survey", ["user_id", "answers", "at"], { json: ["answers"] });
    await byUser("bug_reports", ["user_id", "text", "context", "status", "created_at", "reviewed_at", "reviewed_by"], { order: "id" });
    await byUser("idos_orders", ["id", "user_id", "product", "request_id", "usd_cents", "spoils_quoted", "spoils_paid", "status", "detail", "created_at", "updated_at"], { json: ["detail"] });

    // seeker_claims: one claim per SGT mint across main — a mint already claimed there is dropped.
    const claims = (await src.query<Row>(`select sgt_mint, user_id, wallet, at from seeker_claims where user_id = any($1::uuid[])`, [ids])).rows;
    const mainMints = new Set(
      (await dst.query<{ m: string }>(`select sgt_mint as m from seeker_claims where sgt_mint = any($1::text[])`, [claims.map((c) => c.sgt_mint)])).rows.map((r) => r.m),
    );
    const freeClaims = claims.filter((c) => !mainMints.has(c.sgt_mint as string));
    s.seekerClaimsDropped = claims.length - freeClaims.length;
    add("seeker_claims", await copyRows(dst, "seeker_claims", ["sgt_mint", "user_id", "wallet", "at"], freeClaims));

    // friendships: only pairs where both players are imported.
    const fCols = ["user_lo", "user_hi", "requested_by", "status", "created_at", "accepted_at"];
    const friends = (await src.query<Row & { user_lo: string; user_hi: string }>(`select user_lo::text, user_hi::text, requested_by, status, created_at, accepted_at from friendships`)).rows;
    const kept = keepFriendships(friends, idSet);
    add("friendships", await copyRows(dst, "friendships", fCols, kept));
    if (friends.length > kept.length) s.rowsLeftOut.friendships = friends.length - kept.length;

    // ---------------------------------------------------------------- what stays behind
    for (const t of DROPPED_TABLES) {
      const exists = await src.query<{ r: string | null }>(`select to_regclass($1)::text as r`, [`public.${t}`]);
      if (!exists.rows[0]?.r) continue;
      const n = Number((await src.query<{ n: number }>(`select count(*)::int as n from ${t}`)).rows[0]!.n);
      if (n > 0) s.tablesDropped[t] = n;
    }

    await src.query("rollback");
    await dst.query(opts.dryRun ? "rollback" : "commit");
    return s;
  } catch (e) {
    await src.query("rollback").catch(() => undefined);
    await dst.query("rollback").catch(() => undefined);
    throw e;
  } finally {
    src.release();
    dst.release();
    await Promise.all([srcPool.end(), dstPool.end()]);
  }
}

export function formatSummary(s: ImportSummary): string {
  const L: string[] = [];
  L.push(s.dryRun ? "=== DRY RUN: nothing was written (transaction rolled back) ===" : "=== IMPORT COMMITTED ===");
  L.push(`source users: ${s.sourceUsers}, imported: ${s.imported.users ?? 0}, skipped: ${s.skipped.length}`);
  L.push("imported rows:");
  for (const [k, v] of Object.entries(s.imported)) L.push(`  ${k.padEnd(24)} ${v}`);
  L.push(`items returned from raid to stash: ${s.itemsReturnedFromRaid}`);
  L.push(`items taken off the market (listed → stash, listings not imported): ${s.itemsUnlisted}`);
  if (s.chainAssetsCleared) L.push(`items with chain_asset cleared (asset stays in the iDos vault): ${s.chainAssetsCleared}`);
  if (s.renamed.length) {
    L.push("renamed nicknames:");
    for (const r of s.renamed) L.push(`  ${r.from} → ${r.to}  (${r.id})`);
  }
  if (s.skipped.length) {
    L.push("SKIPPED users (already in main — merge by hand if needed):");
    for (const k of s.skipped)
      L.push(`  ${k.nickname}  src=${k.id}  idos=${k.idosUserId ?? "-"}  reason=${k.reason}  main=${k.mainNickname} ${k.mainId}`);
  }
  if (s.moneyDropped.length) {
    L.push("WARNING balance_cents ≠ 0 on iDos (imported as 0, money not moved):");
    for (const m of s.moneyDropped) L.push(`  ${m.nickname} ${m.id}: ${m.balanceCents}`);
  }
  if (s.walletsDropped.length) {
    L.push("linked wallet dropped (already linked to another main account):");
    for (const w of s.walletsDropped) L.push(`  ${w.nickname} ${w.id}`);
  }
  if (s.seekerClaimsDropped) L.push(`seeker_claims dropped (mint already claimed in main): ${s.seekerClaimsDropped}`);
  if (Object.keys(s.itemsDropped).length) {
    L.push("source items NOT imported:");
    for (const [k, v] of Object.entries(s.itemsDropped)) L.push(`  ${k.padEnd(24)} ${v}`);
  }
  if (Object.keys(s.rowsLeftOut).length) {
    L.push("source rows left out of imported tables (other users / replaced by one idos_import CR entry):");
    for (const [k, v] of Object.entries(s.rowsLeftOut)) L.push(`  ${k.padEnd(24)} ${v}`);
  }
  if (Object.keys(s.tablesDropped).length) {
    L.push("source tables not imported (rows):");
    for (const [k, v] of Object.entries(s.tablesDropped)) L.push(`  ${k.padEnd(24)} ${v}`);
  }
  return L.join("\n");
}
