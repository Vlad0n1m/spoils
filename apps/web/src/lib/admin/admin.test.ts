/**
 * Admin panel against the isolated `extract_test` database (see lib/inventory/test-db.ts): the guard
 * (anyone but a signed-in users.role = 'admin' gets 404, revocation is immediate), the stop-cranes
 * (range, stale value, audit row) and the 7-day metric aggregations on seeded rows, plus the pure
 * KPI rules and a structural check that every /admin page and /api/admin route calls the guard.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/admin/admin.test.ts
 */
process.env.DATABASE_URL ??= "postgresql://localhost:5432/extract_test";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { AUTOSELL, BASE, SEASON_RULES, worldCycleAt, type PlayerExitReport } from "@extract/shared";
import {
  adminAudit,
  creditLedger,
  economyParamLog,
  economyParams,
  pvpKills,
  raidEntries,
  raidExits,
  raids,
  spoilsListings,
  users,
} from "../../db/schema";
import { PARAM, getNumberParam, mintMultParam, setParam } from "../economy/params";
import { economyChanges } from "../economy/changes";
import { baseParams } from "../guild/base";
import type { SeasonInfo } from "../season/config";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { adminNotFound, findAdmin, withAdmin } from "./guard";
import { adminMetrics, buildKpis, type KpiInputs } from "./metrics";
import { adminEconomyExtra } from "./economy";
import { parsePeriod } from "./period";
import { EDITABLE_PARAMS, listAudit, parseParamSetBody, parseReleasedSetBody, readAdminParams, setAdminParam, setReleasedResources } from "./params";
import type { AdminUser } from "./types";

const { db, pool } = openTestDb();
const here = dirname(fileURLToPath(import.meta.url));
const webSrc = join(here, "..", "..");

before(async () => {
  await lockTestDb(pool);
});
after(async () => {
  await closeTestDb(pool);
});
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table admin_audit restart identity`);
});

async function makeAdmin(nick = `adm${randomUUID().slice(0, 6)}`): Promise<AdminUser> {
  const id = await makeUser(db, nick);
  await db.execute(sql`update users set role = 'admin' where id = ${id}`);
  return { id, nickname: nick };
}

// ------------------------------------------------------------------------------------ guard

describe("admin guard", () => {
  test("only a signed-in registered user with role 'admin' passes; revoking works at once", async () => {
    const admin = await makeAdmin("boss");
    const plain = await makeUser(db, "plain");
    assert.equal(await findAdmin(db, null), null);
    assert.equal(await findAdmin(db, {}), null);
    assert.equal(await findAdmin(db, { userId: "not-a-uuid", nickname: "x" }), null);
    assert.equal(await findAdmin(db, { userId: randomUUID(), nickname: "ghost" }), null, "unknown user");
    assert.equal(await findAdmin(db, { userId: plain, nickname: "plain" }), null, "no role");
    assert.equal(await findAdmin(db, { userId: admin.id, nickname: "boss", guest: true }), null, "guest flag never passes");
    assert.deepEqual(await findAdmin(db, { userId: admin.id, nickname: "whatever" }), admin, "nickname comes from the DB");
    // the session nickname is not trusted, the role is re-read every request
    await db.execute(sql`update users set role = null where id = ${admin.id}`);
    assert.equal(await findAdmin(db, { userId: admin.id, nickname: "boss" }), null);
  });

  test("WP-13: a session older than the account's epoch, or of a banned admin, is no admin (uncached, at once)", async () => {
    const admin = await makeAdmin("stolen");
    assert.deepEqual(await findAdmin(db, { userId: admin.id }), admin, "a pre-WP-13 session (no epoch) passes while the epoch is 0");
    await db.execute(sql`update users set session_epoch = 2 where id = ${admin.id}`);
    assert.equal(await findAdmin(db, { userId: admin.id }), null, "Log out everywhere / an admin reset ends the old session");
    assert.equal(await findAdmin(db, { userId: admin.id, epoch: 1 }), null);
    assert.deepEqual(await findAdmin(db, { userId: admin.id, epoch: 2 }), admin, "a session stamped after the reset passes");
    const res = await withAdmin(async () => ({ userId: admin.id, epoch: 1 }), db, async () => new Response("{}", { status: 200 }));
    assert.equal(res.status, 404);
    await db.execute(sql`insert into user_sanctions (user_id, kind, scope, reason, source) values (${admin.id}, 'ban', 'account', 'test', 'admin')`);
    assert.equal(await findAdmin(db, { userId: admin.id, epoch: 2 }), null, "a live ban");
    await db.execute(sql`update user_sanctions set revoked_at = now() where user_id = ${admin.id}`);
    assert.deepEqual(await findAdmin(db, { userId: admin.id, epoch: 2 }), admin, "revoked: passes again");
    await db.execute(sql`insert into user_sanctions (user_id, kind, scope, reason, source, until) values (${admin.id}, 'ban', 'account', 'test', 'admin', now() - interval '1 minute')`);
    assert.deepEqual(await findAdmin(db, { userId: admin.id, epoch: 2 }), admin, "an expired ban does not block");
    await db.execute(sql`insert into user_sanctions (user_id, kind, scope, reason, source) values (${admin.id}, 'chat_mute', 'chat', 'test', 'admin')`);
    assert.deepEqual(await findAdmin(db, { userId: admin.id, epoch: 2 }), admin, "a chat sanction does not block the panel");
  });

  test("users.role accepts only NULL or 'admin'", async () => {
    const id = await makeUser(db, "typo");
    await assert.rejects(db.execute(sql`update users set role = 'Admin' where id = ${id}`), /users_role_known/);
    await assert.rejects(db.execute(sql`update users set role = 'moderator' where id = ${id}`), /users_role_known/);
  });

  test("withAdmin: 404 without calling the handler for non-admins; the handler runs for admins", async () => {
    const admin = await makeAdmin("chief");
    const plain = await makeUser(db, "visitor");
    let calls = 0;
    const handler = async (a: AdminUser) => {
      calls++;
      return new Response(JSON.stringify({ hi: a.nickname }), { status: 200 });
    };
    for (const s of [null, {}, { userId: plain, nickname: "visitor" }, { userId: admin.id, guest: true }]) {
      const res = await withAdmin(async () => s, db, handler);
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: "not_found" });
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
    assert.equal(calls, 0);

    const ok = await withAdmin(async () => ({ userId: admin.id, nickname: "chief" }), db, handler);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { hi: "chief" });
    assert.equal(calls, 1);

    const broken = await withAdmin(async () => {
      throw new Error("cookie");
    }, db, handler);
    assert.equal(broken.status, 404, "a session error is a 404 too");
    const failing = await withAdmin(async () => ({ userId: admin.id }), db, async () => {
      throw new Error("boom");
    });
    assert.equal(failing.status, 500);
    assert.equal(adminNotFound().status, 404);
  });

  test("every /admin page and /api/admin route calls the guard", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/^(page|layout)\.tsx$|^route\.ts$/.test(f)) files.push(p);
      }
    };
    walk(join(webSrc, "app", "admin"));
    walk(join(webSrc, "app", "api", "admin"));
    assert.ok(files.length >= 6, `found ${files.length} admin files`);
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      if (f.endsWith("route.ts")) {
        const handlers = [...src.matchAll(/export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b[\s\S]*?\n}/g)];
        assert.ok(handlers.length > 0, `${f}: no handlers`);
        // The game server's replay ingest is the one server-to-server route here: HMAC-signed, no session.
        const guard = /[\\/]replays[\\/]ingest[\\/]route\.ts$/.test(f) ? /handleReplayIngest\(/ : /adminRoute\(|withAdmin\(/;
        for (const h of handlers) assert.match(h[0], guard, `${f} ${h[1]} must be wrapped in adminRoute`);
      } else {
        assert.match(src, /await requireAdminPage\(\)/, `${f} must call requireAdminPage()`);
      }
    }
  });
});

// ------------------------------------------------------------------------------ stop-cranes

describe("admin params", () => {
  test("defaults match lib/economy/params.ts; read-only rows carry notes", async () => {
    for (const s of EDITABLE_PARAMS) assert.equal(s.def, await getNumberParam(db, s.key), s.key);
    await db.insert(economyParams).values([
      { key: "tax_acc", value: 0.5 },
      { key: "pool_max_per_match", value: 8 },
      { key: mintMultParam(2), value: 0.95 },
      { key: "gs_boot:alpha", value: { serverId: "alpha" } },
    ]);
    const dto = await readAdminParams(db);
    assert.deepEqual(
      dto.params.map((p) => [p.key, p.value, p.stored]),
      EDITABLE_PARAMS.map((s) => [s.key, s.def, false]),
    );
    assert.deepEqual(dto.readOnly.map((r) => r.key).sort(), ["gs_boot:alpha", "mint_mult_t2", "pool_max_per_match", "tax_acc"]);
    assert.ok(dto.readOnly.every((r) => r.note.length > 0));
    assert.match(dto.readOnly.find((r) => r.key === "pool_max_per_match")!.note, /лутом v2/);
    assert.match(dto.readOnly.find((r) => r.key === "mint_mult_t2")!.note, /economy_param_log/);
    assert.equal(dto.readOnly.find((r) => r.key === "mint_mult_t2")!.value, 0.95);
    for (const s of EDITABLE_PARAMS) for (const q of s.quick) assert.ok(q.value >= s.min && q.value <= s.max, `${s.key} quick ${q.value}`);
  });

  test("body parsing", () => {
    assert.equal(parseParamSetBody(null), null);
    assert.equal(parseParamSetBody({ key: "autosell_mult", value: "1.1", expected: 1 }), null);
    assert.equal(parseParamSetBody({ key: "autosell_mult", value: 1.1 }), null);
    assert.equal(parseParamSetBody({ key: "autosell_mult", value: Number.NaN, expected: 1 }), null);
    assert.equal(parseParamSetBody({ key: 5, value: 1, expected: 1 }), null);
    assert.deepEqual(parseParamSetBody({ key: "market_paused", value: 1, expected: 0, note: "  dupe hunt  " }), {
      key: "market_paused",
      value: 1,
      expected: 0,
      note: "dupe hunt",
    });
  });

  test("a change needs the right range and the value the admin saw, and leaves an audit row", async () => {
    const admin = await makeAdmin("vlad");
    for (const key of ["tax_acc", "pool_risk_k", mintMultParam(2)]) {
      assert.deepEqual(await setAdminParam(db, admin, { key, value: 1, expected: 1 }), {
        ok: false,
        error: "unknown_param",
        message: "Этот параметр нельзя менять из админки.",
      }, key);
    }
    const high = await setAdminParam(db, admin, { key: PARAM.AUTOSELL_MULT, value: 1.5, expected: 1 });
    assert.equal(high.ok, false);
    assert.equal(!high.ok && high.error, "out_of_range");
    const neg = await setAdminParam(db, admin, { key: PARAM.MARKET_PAUSED, value: 2, expected: 0 });
    assert.equal(!neg.ok && neg.error, "out_of_range");
    const stale = await setAdminParam(db, admin, { key: PARAM.AUTOSELL_MULT, value: 0.9, expected: 0.8 });
    assert.equal(!stale.ok && stale.error, "stale");
    assert.equal(!stale.ok && stale.current, 1);
    assert.equal((await listAudit(db)).length, 0, "refusals write nothing");

    const at = new Date("2026-10-04T10:00:00Z");
    const r = await setAdminParam(db, admin, { key: PARAM.AUTOSELL_MULT, value: 0.912345, expected: 1, note: "too many CR" }, at);
    assert.ok(r.ok);
    assert.equal(r.param.value, 0.9123, "rounded to 4 decimals like the regulator");
    assert.equal(r.param.stored, true);
    assert.equal(await getNumberParam(db, PARAM.AUTOSELL_MULT), 0.9123, "settlement reads the new value");
    assert.deepEqual(
      { admin: r.audit.admin, action: r.audit.action, target: r.audit.target, old: r.audit.oldValue, new: r.audit.newValue, note: r.audit.note, at: r.audit.at },
      { admin: "vlad", action: "param_set", target: "autosell_mult", old: 1, new: 0.9123, note: "too many CR", at: at.getTime() },
    );

    // pause the P2P market, then a second change against the new value
    const stop = await setAdminParam(db, admin, { key: PARAM.MARKET_PAUSED, value: 1, expected: 0 }, new Date("2026-10-04T11:00:00Z"));
    assert.ok(stop.ok);
    assert.equal(await getNumberParam(db, PARAM.MARKET_PAUSED), 1);
    const again = await setAdminParam(db, admin, { key: PARAM.AUTOSELL_MULT, value: 1, expected: 0.9123 }, new Date("2026-10-04T12:00:00Z"));
    assert.ok(again.ok);
    const audit = await listAudit(db);
    assert.deepEqual(
      audit.map((a) => [a.target, a.oldValue, a.newValue]),
      [
        ["autosell_mult", 0.9123, 1],
        ["market_paused", 0, 1],
        ["autosell_mult", 1, 0.9123],
      ],
      "newest first",
    );
    const rows = await db.select().from(adminAudit);
    assert.ok(rows.every((x) => x.adminId === admin.id && x.adminNickname === "vlad"));
    // HW §10.15: a hand edit of the public autosell multiplier is in the public journal too (reason manual); the pause is not.
    const log = await db.select().from(economyParamLog).orderBy(economyParamLog.id);
    assert.deepEqual(
      log.map((x) => [x.key, x.fromValue, x.toValue, x.reason]),
      [
        ["autosell_mult", 1, 0.9123, "manual"],
        ["autosell_mult", 0.9123, 1, "manual"],
      ],
    );
    const dto = await readAdminParams(db);
    assert.equal(dto.params.find((p) => p.key === PARAM.MARKET_PAUSED)!.value, 1);
    assert.equal(dto.audit.length, 3);
  });
});

// ------------------------------------------------------------------- guild base params (WP-12, GS B-1, B-3)

describe("guild base params (WP-12)", () => {
  const DAY = 86_400_000;
  const END = Date.UTC(2027, 0, 22);
  const START = END - SEASON_RULES.LENGTH_DAYS * DAY;
  const ENV = { end: process.env.SPOILS_SEASON_END, pre: process.env.SPOILS_PRESEASON, id: process.env.SPOILS_SEASON_ID };
  const restore = () => {
    for (const [k, v] of [["SPOILS_SEASON_END", ENV.end], ["SPOILS_PRESEASON", ENV.pre], ["SPOILS_SEASON_ID", ENV.id]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  test("base_cost_scale: both ways before the season starts, only down from the start; every edit is in the public journal", async () => {
    process.env.SPOILS_SEASON_END = new Date(END).toISOString();
    process.env.SPOILS_PRESEASON = "0";
    process.env.SPOILS_SEASON_ID = "s1";
    try {
      const admin = await makeAdmin("vlad");
      const spec = EDITABLE_PARAMS.find((x) => x.key === PARAM.BASE_COST_SCALE)!;
      assert.deepEqual([spec.min, spec.max, spec.def], [...BASE.COST_SCALE_EDIT_RANGE, BASE.COST_SCALE_DEFAULT]);
      const up = await setAdminParam(db, admin, { key: PARAM.BASE_COST_SCALE, value: 1.2, expected: 1 }, new Date(START - DAY));
      assert.ok(up.ok, "before the start: up is fine");
      const upAgain = await setAdminParam(db, admin, { key: PARAM.BASE_COST_SCALE, value: 1.3, expected: 1.2 }, new Date(START + DAY));
      assert.deepEqual(
        { ok: upAgain.ok, error: !upAgain.ok && upAgain.error, current: !upAgain.ok && upAgain.current },
        { ok: false, error: "only_down", current: 1.2 },
      );
      const down = await setAdminParam(db, admin, { key: PARAM.BASE_COST_SCALE, value: 0.9, expected: 1.2 }, new Date(START + DAY));
      assert.ok(down.ok);
      assert.equal((await baseParams(db)).scale, 0.9, "the base reads it");
      const log = await db.select().from(economyParamLog).orderBy(economyParamLog.id);
      assert.deepEqual(log.map((x) => [x.key, x.fromValue, x.toValue, x.reason]), [
        ["base_cost_scale", 1, 1.2, "manual"],
        ["base_cost_scale", 1.2, 0.9, "manual"],
      ]);
      const pub = await economyChanges(db, { now: new Date(START + 2 * DAY) });
      assert.deepEqual(pub.steps.map((x) => [x.key, x.from, x.to]), [["base_cost_scale", 1.2, 0.9], ["base_cost_scale", 1, 1.2]]);
      assert.equal((await listAudit(db)).length, 2, "the refusal wrote nothing");
    } finally {
      restore();
    }
  });

  test("released_resources: strict JSON, the stale check, one public line per resource whose release changed", async () => {
    const admin = await makeAdmin("vlad");
    const pre: SeasonInfo = { id: "s0", pointsId: "s0", name: "Preseason", startsAt: null, endsAt: null, preseason: true, rosterLockAt: null, status: "preseason", rulesVersion: "", rulesSha256: null };
    const dto = await readAdminParams(db);
    assert.equal(dto.released.value, null);
    assert.equal(dto.released.stored, false);
    assert.ok(!dto.readOnly.some((r) => r.key === PARAM.RELEASED_RESOURCES), "its own editor, not read-only");
    assert.equal(parseReleasedSetBody({ value: null }), null, "expected is required");
    assert.deepEqual(parseReleasedSetBody({ value: null, expected: null }), { value: null, expected: null });
    const bad = await setReleasedResources(db, admin, { value: ["oil", "plutonium"], expected: null }, new Date(), pre);
    assert.equal(!bad.ok && bad.error, "bad_value");
    const stale = await setReleasedResources(db, admin, { value: ["oil"], expected: ["water"] }, new Date(), pre);
    assert.equal(!stale.ok && stale.error, "stale");
    const t1 = new Date("2026-11-01T00:00:00Z");
    const gold = Date.parse("2026-12-01T00:00:00Z");
    const r = await setReleasedResources(db, admin, { value: { gold: "2026-12-01T00:00:00Z", oil: 0 }, expected: null, note: "phase 1 early" }, t1, pre);
    assert.ok(r.ok);
    assert.equal(r.changed, 2);
    assert.deepEqual(r.released.value, { gold: "2026-12-01T00:00:00.000Z", oil: "1970-01-01T00:00:00.000Z" });
    assert.deepEqual(Object.keys((await baseParams(db, pre)).released).sort(), ["gold", "oil"]);
    // The stored jsonb comes back with its own key order: the next edit still matches `expected`.
    const back = (await readAdminParams(db)).released.value;
    const r2 = await setReleasedResources(db, admin, { value: null, expected: back }, new Date("2026-11-02T00:00:00Z"), pre);
    assert.ok(r2.ok);
    const log = await db.execute<{ key: string; from_value: unknown; to_value: unknown; reason: string }>(sql`
      select key, from_value, to_value, reason from economy_param_log order by id`);
    assert.deepEqual(
      log.rows.map((x) => [x.key, x.from_value, x.to_value, x.reason]).sort((a, b) => String(a[0]).localeCompare(String(b[0])) || Number(a[2] === null) - Number(b[2] === null)),
      [
        ["release_gold", null, gold, "release"],
        ["release_gold", gold, null, "release"],
        ["release_oil", null, 0, "release"],
        ["release_oil", 0, null, "release"],
      ],
    );
    const pub = await economyChanges(db, { now: new Date("2026-11-03T00:00:00Z") });
    assert.deepEqual(pub.steps.map((x) => [x.resource, x.to]).sort(), [["gold", gold], ["gold", null], ["oil", 0], ["oil", null]].sort());
    const audit = await listAudit(db);
    assert.deepEqual(audit.map((a) => a.target), ["released_resources", "released_resources"]);
    assert.equal(audit[1]!.note, "phase 1 early");
  });
});

// ---------------------------------------------------------------------------------- metrics

const NOW = new Date("2026-10-04T15:00:00Z");
const T = (iso: string) => new Date(iso);
const cycleOf = (d: Date) => worldCycleAt(d.getTime()).cycle;

async function mkUser(nick: string, createdAt: string, credits = 1000): Promise<string> {
  const [u] = await db
    .insert(users)
    .values({ email: `${nick}@test.local`, passwordHash: "x", nickname: nick, depositAddress: `dep-${nick}`, createdAt: T(createdAt), credits })
    .returning({ id: users.id });
  return u!.id;
}

async function mkRaid(cycle: number, shard: number, status: "running" | "settled" = "running"): Promise<string> {
  const matchId = randomUUID();
  await db.insert(raids).values({
    matchId,
    mode: "live",
    mapId: "steppe",
    matchSeed: 1,
    status,
    kind: "world",
    cycleId: cycle,
    shard,
    endsAt: NOW,
  });
  return matchId;
}

async function mkEntry(v: { userId: string; matchId: string; at: string; status?: "active" | "exited"; guest?: boolean; gear?: boolean; cycle?: number }) {
  const at = T(v.at);
  await db.insert(raidEntries).values({
    entryId: randomUUID(),
    matchId: v.matchId,
    cycleId: v.cycle ?? cycleOf(at),
    userId: v.userId,
    guest: v.guest ?? false,
    freeKit: !v.gear,
    status: v.status ?? "exited",
    createdAt: at,
  });
}

async function mkExit(userId: string, exit: "extract" | "dead" | "mia", at: string, credits = 0, guest = false) {
  await db.insert(raidExits).values({
    entryId: randomUUID(),
    matchId: randomUUID(),
    userId,
    exit,
    report: {} as PlayerExitReport,
    credits,
    guest,
    at: T(at),
  });
}

/** A P2P lot sold at `price` SPOILS at `at` (the price index of the KPIs; loot v2: no CR trades). */
async function mkTrade(template: string, price: number, at: string) {
  const seller = await makeUser(db);
  const buyer = await makeUser(db);
  const itemId = await makeItem(db, { def: "pistol", state: "in_stash", ownerId: buyer });
  await db.insert(spoilsListings).values({ itemId, sellerId: seller, template, priceSpoils: price, status: "sold", expiresAt: NOW, buyerId: buyer, closedAt: T(at) });
}

describe("admin metrics", () => {
  test("7-day aggregations: online, days, CR, items and the §4 KPIs", async () => {
    const A = await mkUser("veteran", "2026-09-20T10:00:00Z", 3000);
    const B = await mkUser("newbie_b", "2026-10-01T10:00:00Z");
    const C = await mkUser("newbie_c", "2026-10-02T09:00:00Z");
    const D = await mkUser("newbie_d", "2026-10-03T12:00:00Z");
    const G = randomUUID(); // guest: no users row

    const wc = cycleOf(NOW);
    const M0 = await mkRaid(wc, 0);
    const M1 = await mkRaid(wc, 1);
    await mkRaid(wc - 1, 0, "settled");
    const Mold = await mkRaid(wc - 11, 0, "settled");

    // on the map now: A (gear) + guest on shard 0, B on shard 1; C stuck on an old map
    await mkEntry({ userId: A, matchId: M0, at: "2026-10-04T14:50:00Z", status: "active", gear: true, cycle: wc });
    await mkEntry({ userId: G, matchId: M0, at: "2026-10-04T14:52:00Z", status: "active", guest: true, cycle: wc });
    await mkEntry({ userId: B, matchId: M1, at: "2026-10-04T14:55:00Z", status: "active", cycle: wc });
    await mkEntry({ userId: C, matchId: Mold, at: "2026-10-04T07:00:00Z", status: "active" });
    // earlier entries: B comes back the day after registering (D1), A with gear; D yesterday; one before the window
    await mkEntry({ userId: B, matchId: randomUUID(), at: "2026-10-02T05:00:00Z" });
    await mkEntry({ userId: A, matchId: randomUUID(), at: "2026-10-02T06:00:00Z", gear: true });
    await mkEntry({ userId: D, matchId: randomUUID(), at: "2026-10-03T13:00:00Z" });
    await mkEntry({ userId: A, matchId: randomUUID(), at: "2026-09-25T06:00:00Z" });

    await mkExit(B, "dead", "2026-10-02T05:30:00Z");
    await mkExit(B, "extract", "2026-10-02T06:30:00Z", 400);
    await mkExit(A, "extract", "2026-10-02T07:00:00Z", 500);
    await mkExit(D, "dead", "2026-10-03T14:00:00Z");
    await mkExit(D, "dead", "2026-10-03T14:20:00Z");
    await mkExit(D, "dead", "2026-10-03T14:40:00Z");
    await mkExit(C, "mia", "2026-10-04T08:00:00Z");
    await mkExit(G, "extract", "2026-10-04T09:00:00Z", 300, true);
    await mkExit(A, "extract", "2026-09-25T07:00:00Z", 999); // before the window

    await db.insert(pvpKills).values([
      { killerId: A, victimId: D, matchId: randomUUID(), entryId: randomUUID(), ranked: true, at: T("2026-10-03T14:00:00Z") },
      { killerId: A, victimId: D, matchId: randomUUID(), entryId: randomUUID(), ranked: false, at: T("2026-10-03T14:20:00Z") },
      { killerId: B, victimId: A, matchId: randomUUID(), entryId: randomUUID(), ranked: true, at: T("2026-10-04T10:00:00Z") },
      { killerId: B, victimId: A, matchId: randomUUID(), entryId: randomUUID(), ranked: true, at: T("2026-09-20T10:00:00Z") },
    ]);

    await db.insert(creditLedger).values([
      { userId: A, delta: 500, reason: "autosell", refId: "x3", balanceAfter: 1500, at: T("2026-10-02T07:00:00Z") },
      { userId: B, delta: 400, reason: "autosell", refId: "x2", balanceAfter: 1400, at: T("2026-10-02T06:30:00Z") },
      { userId: B, delta: 100, reason: "giveaway", refId: "g", balanceAfter: 1500, at: T("2026-10-03T08:00:00Z") },
      { userId: A, delta: -200, reason: "consumables", refId: "c", balanceAfter: 1300, at: T("2026-10-04T09:00:00Z") },
      { userId: B, delta: -50, reason: "listing_fee", refId: "l", balanceAfter: 1450, at: T("2026-10-04T10:00:00Z") },
      { userId: A, delta: 1000, reason: "admin", refId: "old", balanceAfter: 2000, at: T("2026-09-20T10:00:00Z") },
    ]);

    await makeItem(db, { def: "pistol", state: "in_stash", ownerId: A });
    await makeItem(db, { def: "pistol", state: "in_stash", ownerId: A });
    await makeItem(db, { def: "pistol", state: "in_stash", ownerId: A, bound: true });
    await makeItem(db, { def: "pistol", state: "listed", ownerId: B });
    await makeItem(db, { def: "pistol", state: "destroyed" });

    // prices: rifle lots sold at 1000 through the week, at 600 today → −40%; thin templates ignored
    for (const d of ["2026-09-29", "2026-09-30", "2026-10-01", "2026-10-02"]) await mkTrade("weapon:rifle:1", 1000, `${d}T12:00:00Z`);
    await mkTrade("weapon:rifle:1", 600, "2026-10-04T10:00:00Z");
    await mkTrade("weapon:rifle:1", 600, "2026-10-04T11:00:00Z");
    await mkTrade("weapon:smg:0", 400, "2026-10-04T12:00:00Z");
    // the sales above added 7 sold pistols (in_stash, a buyer's): item states below include them
    const m = await adminMetrics(db, { now: NOW, worldNowMs: NOW.getTime() });

    assert.equal(m.since, Date.parse("2026-09-28T00:00:00Z"));
    assert.deepEqual(m.online.shards, [
      { shard: 0, matchId: M0, registered: 1, guests: 1 },
      { shard: 1, matchId: M1, registered: 1, guests: 0 },
    ]);
    assert.deepEqual([m.online.total, m.online.registered, m.online.guests, m.online.staleActive], [3, 2, 1, 1]);
    assert.equal(m.online.cycle, wc);

    assert.deepEqual(m.days.map((d) => d.day), ["2026-09-28", "2026-09-29", "2026-09-30", "2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04"]);
    const day = (k: string) => m.days.find((d) => d.day === k)!;
    assert.deepEqual(
      m.days.map((d) => [d.entries, d.entriesGuest, d.entriesGear]),
      [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [2, 0, 1], [1, 0, 0], [4, 1, 1]],
    );
    assert.deepEqual(day("2026-10-02").exits, { extract: 2, dead: 1, mia: 0, timeout: 0 });
    assert.deepEqual(day("2026-10-03").exits, { extract: 0, dead: 3, mia: 0, timeout: 0 });
    assert.deepEqual(day("2026-10-04").exits, { extract: 1, dead: 0, mia: 1, timeout: 0 });
    assert.equal(day("2026-10-03").deaths, 3);
    assert.deepEqual([day("2026-10-03").pvpKills, day("2026-10-03").pvpRanked, day("2026-10-04").pvpKills], [2, 1, 1]);
    assert.deepEqual(
      m.days.map((d) => [d.crIn, d.crOut]),
      [[0, 0], [0, 0], [0, 0], [0, 0], [900, 0], [100, 0], [0, 250]],
    );

    assert.deepEqual([m.credits.in7d, m.credits.out7d], [1000, 250]);
    assert.deepEqual(
      m.credits.byReason.map((r) => [r.reason, r.in7d, r.out7d, r.inToday, r.outToday]),
      [
        ["autosell", 900, 0, 0, 0],
        ["consumables", 0, 200, 0, 200],
        ["giveaway", 100, 0, 0, 0],
        ["listing_fee", 0, 50, 0, 50],
      ],
      "the pre-window admin credit is out",
    );

    assert.equal("house" in m, false, "loot v2: no treasury (house) section");

    assert.deepEqual(Object.fromEntries(m.items.byState.map((s) => [s.state, s.n])), {
      in_stash: 3 + 7,
      listed: 1,
      destroyed: 1,
    });

    const k = Object.fromEntries(m.kpis.map((x) => [x.id, x]));
    assert.deepEqual([k.cr_ratio!.value, k.cr_ratio!.status], ["4.00", "warn"], "1000 / 250; no three-day alarm without sinks");
    assert.deepEqual([k.cr_per_entry!.value, k.cr_per_entry!.status], ["129", "alarm"], "900 CR over 7 registered exits");
    assert.deepEqual([k.tradable_per_player!.value, k.tradable_per_player!.status], ["0.75", "warn"], "A 2 unbound + B 1 listed over 4 players");
    assert.deepEqual([k.price_vs_median!.value, k.price_vs_median!.status], ["−40%", "alarm"]);
    assert.deepEqual([k.extract_share!.value, k.extract_share!.status], ["38%", "ok"], "3 of 8, guest exits included");
    assert.deepEqual([k.newbie_3!.value, k.newbie_3!.status], ["50%", "warn"], "B extracted, D died 3 times, C undecided");
    assert.deepEqual([k.retention_d1!.value, k.retention_d1!.status], ["50%", "ok"], "B back the next day, C not; D registered yesterday");
    assert.deepEqual([k.mia_share!.value, k.mia_share!.status], ["13%", "alarm"]);
    assert.deepEqual([k.gear_share!.value, k.gear_share!.status], ["33%", "warn"], "2 of 6 registered entries");
    assert.deepEqual([k.median_cr!.value, k.median_cr!.status], ["1 000", "ok"].map((s) => s.replace(" ", " ")), "inside AUTOSELL.BAL_LO–BAL_HI (loot v2: 800–2 500)");
    for (const id of ["invariants", "retention_d7", "retention_d30", "bug_response"]) {
      assert.deepEqual([k[id]!.value, k[id]!.status], [null, "none"], id);
    }
  });

  test("an empty database gives zeros and «нет данных», not errors", async () => {
    const m = await adminMetrics(db, { now: NOW, worldNowMs: NOW.getTime() });
    assert.equal(m.days.length, 7);
    assert.equal(m.online.total, 0);
    assert.deepEqual(m.items.byState, []);
    assert.ok(m.kpis.every((k) => k.status === "none" && k.value === null), JSON.stringify(m.kpis.filter((k) => k.value !== null)));
  });
});

describe("admin economy (period sections, loot v2)", () => {
  test("P2P market in SPOILS, the regulator's M / D, finds by class, destroyed by reason, legendary tokens; no CR market", async () => {
    const A = await mkUser("seller_a", "2026-09-20T10:00:00Z");
    const B = await mkUser("buyer_b", "2026-09-21T10:00:00Z");
    const p = parsePeriod({ days: "7", internal: "1" }, NOW.getTime());
    // Two lots, one sold today for 900 SPOILS.
    const lot = async (status: "active" | "sold", at: string) => {
      const itemId = await makeItem(db, { def: "rifle", rarity: 1, state: status === "sold" ? "in_stash" : "listed", ownerId: status === "sold" ? B : A });
      await db.insert(spoilsListings).values({
        itemId, sellerId: A, template: "weapon:rifle:1", priceSpoils: 900, status, expiresAt: NOW, createdAt: T(at),
        ...(status === "sold" ? { buyerId: B, closedAt: T(at) } : {}),
      });
    };
    await lot("sold", "2026-10-04T09:00:00Z");
    await lot("active", "2026-10-03T09:00:00Z");
    // Finds: a tradable one, one bound by the soft cap, a Worn one and a field find; two destroyed rows.
    const find = async (cls: "tradable" | "worn", bound: boolean, field = false) => {
      const id = await makeItem(db, { def: "smg", rarity: 1, ownerId: B, bound });
      await db.execute(sql`update items set origin = 'mint', mint_class = ${cls}, found_by = ${B}, found_tier = 2, found_at = ${T("2026-10-04T08:00:00Z")} where id = ${id}`);
      if (field) await db.execute(sql`insert into item_events (item_id, to_state, to_owner, reason, ref_id) values (${id}, 'in_stash', ${B}, 'field_found', 'e1')`);
      return id;
    };
    await find("tradable", false);
    await find("tradable", true);
    await find("worn", true);
    await find("worn", true, true);
    const gone = await makeItem(db, { def: "rifle", rarity: 2, state: "destroyed" });
    await db.execute(sql`insert into item_events (item_id, from_state, to_state, reason, ref_id, at) values (${gone}, 'in_raid', 'destroyed', 'break', 'm1', ${T("2026-10-04T10:00:00Z")})`);
    await setParam(db, mintMultParam(2), 1.05);

    const x = await adminEconomyExtra(db, p);
    assert.deepEqual(x.market.totals, { lots: 2, sales: 1, volumeSpoils: 900, feeSpoils: 45, buyers: 1, sellers: 1 });
    assert.deepEqual(x.market.salesByDay.at(-1), 1);
    assert.deepEqual(x.market.topTemplates, [{ template: "weapon:rifle:1", sales: 1, volumeSpoils: 900 }]);
    assert.deepEqual(
      Object.fromEntries(x.market.lotStatus.map((r) => [r.status, r.n])),
      { sold: 1, active: 1 },
    );
    assert.deepEqual(x.loot.finds, { tradable: 1, tradableBound: 1, worn: 1, field: 1 });
    assert.deepEqual(x.loot.destroyedByReason, [{ reason: "break", n: 1 }]);
    const t2 = x.loot.regulator.find((r) => r.tier === 2)!;
    assert.equal(t2.mintMult, 1.05);
    assert.ok(t2.destroyed >= 0 && t2.minted >= 0);
    assert.deepEqual(x.loot.legendary, { tokens: 0, made: 0 });
    assert.equal("onchain" in x.market, false);
  });
});

// ----------------------------------------------------------------------------- KPI rules

describe("buildKpis", () => {
  const base: KpiInputs = {
    crIn7: 1100,
    crOut7: 1000,
    crLast3: [
      { cin: 110, cout: 100 },
      { cin: 110, cout: 100 },
      { cin: 110, cout: 100 },
    ],
    regExits: 10,
    regExitCr: 4000,
    players: 10,
    tradable: 5,
    medianCr: 1_500,
    autosell: 1,
    prices: [{ n24: 3, m24: 1000, n7: 10, m7: 1000 }],
    exitsAll: 10,
    extracts: 4,
    mia: 0,
    regEntries: 10,
    gearEntries: 5,
    newbies: { extracted: 8, decided: 10, total: 12 },
    d1: { cohort: 10, back: 4 },
  };
  const status = (i: KpiInputs) => Object.fromEntries(buildKpis(i).map((k) => [k.id, k.status]));

  test("healthy numbers are all ok; rows without a source are «нет данных»", () => {
    const s = status(base);
    for (const id of ["cr_ratio", "cr_per_entry", "tradable_per_player", "price_vs_median", "extract_share", "newbie_3", "retention_d1", "mia_share", "gear_share", "median_cr"]) {
      assert.equal(s[id], "ok", id);
    }
    for (const id of ["invariants", "retention_d7", "retention_d30", "bug_response"]) assert.equal(s[id], "none", id);
    const rows = buildKpis(base);
    assert.deepEqual(
      rows.filter((r) => r.source === "§4").map((r) => r.id),
      ["cr_ratio", "cr_per_entry", "tradable_per_player", "price_vs_median", "invariants", "extract_share", "newbie_3", "retention_d1", "retention_d7", "retention_d30", "bug_response"],
      "ALPHA_PLAN §4 order",
    );
  });

  test("CR ratio: alarm only when each of the last three days is above 1.4", () => {
    const hot = { cin: 150, cout: 100 };
    assert.equal(status({ ...base, crIn7: 1500, crLast3: [hot, hot, hot] }).cr_ratio, "alarm");
    assert.equal(status({ ...base, crIn7: 1500, crLast3: [hot, { cin: 100, cout: 100 }, hot] }).cr_ratio, "warn");
    assert.equal(status({ ...base, crOut7: 0 }).cr_ratio, "none");
  });

  test("bands and alarms", () => {
    assert.equal(status({ ...base, regExitCr: 2400 }).cr_per_entry, "alarm"); // 240 < 250
    assert.equal(status({ ...base, regExitCr: 3000 }).cr_per_entry, "warn"); // 300
    assert.equal(status({ ...base, regExitCr: 6100 }).cr_per_entry, "alarm"); // 610 > 600
    assert.equal(status({ ...base, tradable: 2 }).tradable_per_player, "alarm"); // 0.2
    assert.equal(status({ ...base, tradable: 16 }).tradable_per_player, "alarm"); // 1.6
    assert.equal(status({ ...base, extracts: 2 }).extract_share, "alarm"); // 20%
    assert.equal(status({ ...base, extracts: 3 }).extract_share, "warn"); // 30%
    assert.equal(status({ ...base, newbies: { extracted: 4, decided: 10, total: 10 } }).newbie_3, "alarm");
    assert.equal(status({ ...base, d1: { cohort: 10, back: 3 } }).retention_d1, "warn");
    assert.equal(status({ ...base, mia: 1 }).mia_share, "warn"); // 10%
    assert.equal(status({ ...base, gearEntries: 2 }).gear_share, "alarm");
    assert.equal(status({ ...base, autosell: AUTOSELL.MIN }).median_cr, "alarm", "regulator at its floor");
    assert.equal(status({ ...base, medianCr: AUTOSELL.BAL_LO - 1 }).median_cr, "warn");
    assert.equal(status({ ...base, autosell: 1 }).median_cr, "ok", "×1 is the normal ceiling, not an edge");
    assert.equal(status({ ...base, medianCr: 9000 }).median_cr, "warn");
  });

  test("price KPI: median over templates with enough trades", () => {
    const k = (prices: KpiInputs["prices"]) => buildKpis({ ...base, prices }).find((x) => x.id === "price_vs_median")!;
    assert.equal(k([{ n24: 1, m24: 500, n7: 10, m7: 1000 }]).status, "none", "one trade in 24 h is too thin");
    assert.equal(k([{ n24: 2, m24: 500, n7: 3, m7: 1000 }]).status, "none", "three in the window is too thin");
    const mixed = k([
      { n24: 2, m24: 1300, n7: 5, m7: 1000 },
      { n24: 2, m24: 700, n7: 5, m7: 1000 },
      { n24: 2, m24: 1100, n7: 5, m7: 1000 },
    ]);
    assert.deepEqual([mixed.value, mixed.status], ["+10%", "ok"]);
    assert.equal(k([{ n24: 2, m24: 1300, n7: 5, m7: 1000 }]).status, "warn");
  });
});
