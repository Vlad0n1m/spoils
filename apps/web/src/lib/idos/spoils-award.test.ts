/**
 * SPOILS for daily tasks, the pure parts: grant ids and metrics, the env config, the anti-abuse rules
 * (spoils-rules.ts), and the two iDos calls against a fake iDos (spoils-award.ts): request shape,
 * FunctionResult / Data.Error, the claim's Main vs Main_IOU entries, an expired ticket.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/idos/spoils-award.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { claimReward, executeAward, grantedSpoils, parseClaim, parseExecute } from "./spoils-award";
import { grantIdOf, rankMetric, spoilsConfig, spoilsIneligible, spoilsRewardFor, tooNew, type SpoilsConfig } from "./spoils-rules";

const ACCOUNT = "8YECHSD4/user_abc123";
const TICKET = "T".repeat(40);

type Call = { url: string; init: RequestInit };

function fakeFetch(status: number, body: unknown, calls: Call[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

describe("spoils rules", () => {
  it("grant id, metric and reward per rank of the day", () => {
    assert.equal(grantIdOf("2026-10-10", 1, "u1"), "2026-10-10:1:u1");
    assert.equal(grantIdOf("2026-10-10", 3, "u1"), "2026-10-10:3:u1");
    assert.deepEqual([1, 2, 3].map(rankMetric), ["spoils_slot1", "spoils_slot2", "spoils_slot3"]);
    assert.deepEqual([0, 1, 2, 3, 4, 1.5].map(spoilsRewardFor), [null, 100, 200, 500, null, null]);
  });

  it("config: off by default, defaults level 1 / no age gate / 300 (Vlad 11.10: SPOILS from the first day)", () => {
    assert.deepEqual(spoilsConfig({}), { enabled: false, minLevel: 1, minAgeH: 0, dailyGrants: 300, awardKey: null });
    const c = spoilsConfig({
      SPOILS_REWARDS_ENABLED: "true",
      SPOILS_REWARD_MIN_LEVEL: "5",
      SPOILS_REWARD_MIN_AGE_H: "24",
      SPOILS_REWARD_DAILY_GRANTS: "abc",
      IDOS_CC_AWARD_KEY: " k1 ",
    });
    assert.deepEqual(c, { enabled: true, minLevel: 5, minAgeH: 24, dailyGrants: 300, awardKey: "k1" }, "the env can still set an age gate");
    assert.equal(spoilsConfig({ SPOILS_REWARDS_ENABLED: "yes" }).enabled, false);
  });

  it("anti-abuse: flag, link, level, age, task", () => {
    const cfg: SpoilsConfig = { enabled: true, minLevel: 3, minAgeH: 24, dailyGrants: 300, awardKey: "k" };
    const now = new Date("2026-10-10T12:00:00Z");
    const old = new Date("2026-10-08T12:00:00Z");
    const ok = { linked: true, level: 3, createdAt: old };
    assert.equal(spoilsIneligible(cfg, ok, "extract_twice", now), null);
    assert.equal(spoilsIneligible({ ...cfg, enabled: false }, ok, "extract_twice", now), "disabled");
    assert.equal(spoilsIneligible(cfg, { ...ok, linked: false }, "extract_twice", now), "not_linked");
    assert.equal(spoilsIneligible(cfg, { ...ok, level: 2 }, "extract_twice", now), "low_level");
    assert.equal(spoilsIneligible(cfg, { ...ok, createdAt: new Date("2026-10-09T13:00:00Z") }, "extract_twice", now), "too_new");
    assert.equal(spoilsIneligible(cfg, ok, "pvp_kills_3" as never, now), "pvp_task");
  });

  it("default config: an account made a minute ago at level 1 earns right away", () => {
    const cfg = spoilsConfig({ SPOILS_REWARDS_ENABLED: "1" });
    const now = new Date("2026-10-11T12:00:00Z");
    const fresh = { linked: true, level: 1, createdAt: new Date(now.getTime() - 60_000) };
    assert.equal(spoilsIneligible(cfg, fresh, "extract_twice", now), null);
    assert.equal(tooNew(cfg, fresh.createdAt, now), false);
    // Even a created_at a little ahead of this server's clock (another host wrote it).
    assert.equal(spoilsIneligible(cfg, { ...fresh, createdAt: new Date(now.getTime() + 5_000) }, "extract_twice", now), null);
  });
});

describe("executeAward", () => {
  it("sends spoilsAward with the key, grant id and metric, with the player's ticket", async () => {
    const calls: Call[] = [];
    const r = await executeAward(
      TICKET,
      ACCOUNT,
      { grantId: "2026-10-10:1:u1", metric: "spoils_slot1", value: 1 },
      { awardKey: "secret-k", baseUrl: "https://api.test", fetchImpl: fakeFetch(200, { Success: true, Data: { FunctionResult: { ok: true } } }, calls) },
    );
    assert.deepEqual(r, { kind: "awarded" });
    assert.equal(calls[0]!.url, "https://api.test/api/v2/8YECHSD4/Client/CloudCode/Execute/user_abc123");
    const h = calls[0]!.init.headers as Record<string, string>;
    assert.equal(h.Authorization, `Bearer ${TICKET}`);
    assert.equal(h["X-IG-Platform"], "Web");
    assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
      UserID: "user_abc123",
      ClientSessionTicket: TICKET,
      FunctionName: "spoilsAward",
      FunctionParameter: { k: "secret-k", grantId: "2026-10-10:1:u1", metric: "spoils_slot1", value: 1 },
    });
  });

  it("sends nothing without a key or with a malformed account", async () => {
    const calls: Call[] = [];
    const args = { grantId: "g", metric: "spoils_slot1", value: 1 };
    assert.deepEqual(await executeAward(TICKET, ACCOUNT, args, { awardKey: null, fetchImpl: fakeFetch(200, {}, calls) }), { kind: "not_configured" });
    assert.deepEqual(await executeAward(TICKET, "no-slash", args, { awardKey: "k", fetchImpl: fakeFetch(200, {}, calls) }), { kind: "not_configured" });
    assert.equal(calls.length, 0);
  });

  it("expired ticket → invalid_session", async () => {
    const r = await executeAward(TICKET, ACCOUNT, { grantId: "g", metric: "m", value: 1 }, { awardKey: "k", fetchImpl: fakeFetch(401, { Success: false, Error: "Session expired" }) });
    assert.deepEqual(r, { kind: "invalid_session" });
  });

  it("parses FunctionResult and Data.Error", () => {
    assert.deepEqual(parseExecute({ kind: "ok", data: { FunctionResult: { duplicate: true } } }), { kind: "duplicate" });
    assert.deepEqual(parseExecute({ kind: "ok", data: { FunctionResult: { reason: "daily_cap" } } }), { kind: "daily_cap" });
    assert.deepEqual(parseExecute({ kind: "ok", data: { FunctionResult: null } }), { kind: "awarded" });
    assert.deepEqual(parseExecute({ kind: "ok", data: { Error: "JavaScriptException: forbidden" } }), {
      kind: "script_error",
      error: "JavaScriptException: forbidden",
    });
    assert.equal(parseExecute({ kind: "ok", data: { Error: { Message: "x" } } }).kind, "script_error");
    assert.equal(parseExecute({ kind: "ok", data: { FunctionResult: { reason: "other" } } }).kind, "script_error");
    assert.deepEqual(parseExecute({ kind: "refused", error: "HandlerNotFound" }), { kind: "script_error", error: "HandlerNotFound" });
    assert.deepEqual(parseExecute({ kind: "unavailable" }), { kind: "unavailable" });
  });
});

describe("claimReward", () => {
  const grant = (entries: unknown[]) => ({ Success: true, Data: { Resources: { Grant: { Standard: { Entries: entries } } } } });

  it("claims the daily quest of the slot and reads Main", async () => {
    const calls: Call[] = [];
    const r = await claimReward(TICKET, ACCOUNT, "spoils_slot2", {
      baseUrl: "https://api.test",
      fetchImpl: fakeFetch(200, grant([{ Type: "CryptoCurrency", CurrencyID: "Main", Amount: 50 }]), calls),
    });
    assert.deepEqual(r, { kind: "claimed", amount: 50 });
    assert.equal(calls[0]!.url, "https://api.test/api/v2/8YECHSD4/Client/Quest/ClaimQuestReward/user_abc123");
    assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
      UserID: "user_abc123",
      ClientSessionTicket: TICKET,
      QuestID: "spoils_slot2",
      CycleID: "daily",
    });
  });

  it("Main_IOU → iou; neither → not_ready", async () => {
    const r = await claimReward(TICKET, ACCOUNT, "spoils_slot1", {
      fetchImpl: fakeFetch(200, grant([{ Type: "VirtualCurrency", CurrencyID: "Main_IOU", Amount: "50" }])),
    });
    assert.deepEqual(r, { kind: "iou", amount: 50 });
    assert.equal(parseClaim({ kind: "ok", data: { Resources: { Grant: { Standard: { Entries: [{ CurrencyID: "CO", Amount: 5 }] } } } } }).kind, "not_ready");
    assert.equal(parseClaim({ kind: "ok", data: {} }).kind, "not_ready");
  });

  it("refusals: already claimed, not complete, other", () => {
    assert.deepEqual(parseClaim({ kind: "refused", error: "Reward already claimed" }), { kind: "already_claimed" });
    assert.equal(parseClaim({ kind: "refused", error: "Quest is not completed" }).kind, "not_ready");
    assert.equal(parseClaim({ kind: "refused", error: "CycleID is required for cyclic quest" }).kind, "refused");
    assert.deepEqual(parseClaim({ kind: "invalid_session" }), { kind: "invalid_session" });
  });

  it("grantedSpoils sums Main and the IOU, ignores bad amounts", () => {
    assert.deepEqual(
      grantedSpoils({
        Resources: {
          Grant: {
            Standard: {
              Entries: [
                { CurrencyID: "Main", Amount: 10 },
                { CurrencyID: "Main", Amount: "5" },
                { CurrencyID: "Main_IOU", Amount: 3 },
                { CurrencyID: "Main", Amount: -1 },
                { CurrencyID: "Main", Amount: "x" },
              ],
            },
          },
        },
      }),
      { main: 15, iou: 3 },
    );
    assert.deepEqual(grantedSpoils(null), { main: 0, iou: 0 });
  });
});
