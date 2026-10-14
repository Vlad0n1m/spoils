/**
 * Integrity, the pure parts (WP-13): network prefixes and HMAC marks (never a raw value), device hints,
 * re-auth windows, the season locks, the quest-SPOILS faucet arithmetic, the writers allowlist and the
 * exit telemetry schema (bad telemetry is dropped, never the exit).
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/integrity/pure.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { INTEGRITY, SEASON_RULES } from "@extract/shared";
import { playerExitReportSchema } from "../inventory/report-schemas";
import { integrityWriters, isIntegrityWriter } from "./audit";
import { writerOnly } from "./admin-route";
import { freshAuth, guildReauthAction, reauthRequired, walletReauthCounts } from "./reauth";
import { inMergeLock, seasonLocks } from "./season-clock";
import { deviceString, ipPrefix, markHash, marksOf, marksSecret, parseDeviceHint } from "./signals";
import { faucetCovered, moveToOwner } from "../spoils-pay/faucet";
import { flagPinUntil, windowStart } from "./replay-pins";
import { dayKey, pairSubject, weekKey } from "./flags";
import { markDone, markDue } from "./device-hint";
import { isBanned, noteBan, noteUnban, resetSessionGate } from "./session-gate";

const DAY = 86_400_000;
const SECRET = "x".repeat(40);

describe("session marks", () => {
  test("network prefixes: IPv4 /24, IPv6 /48, mapped IPv4, garbage → null", () => {
    assert.equal(ipPrefix("203.0.113.77"), "203.0.113.0/24");
    assert.equal(ipPrefix("203.0.113.77:443"), "203.0.113.0/24");
    assert.equal(ipPrefix("::ffff:203.0.113.9"), "203.0.113.0/24");
    assert.equal(ipPrefix("2001:db8:abcd:12::1"), "2001:db8:abcd::/48");
    assert.equal(ipPrefix("[2001:0db8:0000:0012::1]"), "2001:db8:0::/48");
    assert.equal(ipPrefix("::1"), "0:0:0::/48");
    assert.equal(ipPrefix("unknown"), null);
    assert.equal(ipPrefix("300.1.1.1"), null);
    assert.equal(ipPrefix("example.com"), null);
    assert.equal(ipPrefix(null), null);
  });
  test("an HMAC per salt and kind, 32 hex chars; the value itself never appears", () => {
    const h = markHash(SECRET, "s1", "ip", "203.0.113.0/24");
    assert.match(h, /^[0-9a-f]{32}$/);
    assert.equal(markHash(SECRET, "s1", "ip", "203.0.113.0/24"), h, "stable");
    assert.notEqual(markHash(SECRET, "s2", "ip", "203.0.113.0/24"), h, "a new season, a new salt");
    assert.notEqual(markHash(SECRET, "s1", "dev", "203.0.113.0/24"), h);
    const marks = marksOf(SECRET, "s1", { ip: "203.0.113.77", userAgent: "UA", device: parseDeviceHint({ gpu: "g", screen: "1x1", tz: "UTC", lang: "en", install: "i" }), visitorId: "AA" });
    assert.deepEqual(marks.map((m) => m.kind), ["ip", "dev", "visitor"]);
    assert.ok(!JSON.stringify(marks).includes("203.0.113"));
    assert.deepEqual(marksOf(null, "s1", { ip: "203.0.113.77" }), [], "off without the secret");
  });
  test("the secret must be long; device hints are clipped and need something", () => {
    assert.equal(marksSecret({ INTEGRITY_HASH_SECRET: "short" }), null);
    assert.equal(marksSecret({ INTEGRITY_HASH_SECRET: SECRET }), SECRET);
    assert.equal(parseDeviceHint(null), null);
    assert.equal(parseDeviceHint({ lang: "en" }), null);
    const h = parseDeviceHint({ gpu: "g".repeat(500), screen: "390x844@3", tz: "Asia/Almaty", lang: "en", install: "abc" })!;
    assert.equal(h.gpu.length, 160);
    assert.equal(deviceString("UA", h).split("\u001f").length, 6);
  });
});

describe("device mark on a shared browser (GS §8.2 dev_h, §8.9)", () => {
  test("the day's mark is due per account: a second account signed in the same day posts its own", () => {
    const m = new Map<string, string>();
    const s = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
    const A = "AAAAAAAA-0000-4000-8000-000000000001";
    const B = "bbbbbbbb-0000-4000-8000-000000000002";
    m.set("spoils_dev_day", "2026-10-14"); // the old per-browser key of an earlier build
    assert.equal(markDue(s, A, "2026-10-14"), true, "the old browser-wide key no longer silences anyone");
    markDone(s, A, "2026-10-14");
    assert.equal(m.has("spoils_dev_day"), false, "the old key goes");
    assert.equal(markDue(s, A, "2026-10-14"), false);
    assert.equal(markDue(s, A.toLowerCase(), "2026-10-14"), false, "ids compare case-blind");
    assert.equal(markDue(s, B, "2026-10-14"), true, "account B on the same browser the same day still posts");
    markDone(s, B, "2026-10-14");
    assert.equal(markDue(s, B, "2026-10-14"), false);
    assert.equal(markDue(s, A, "2026-10-15"), true, "a new UTC day");
  });
});

describe("re-auth and season locks", () => {
  const end = Date.UTC(2027, 0, 31);
  const locks = seasonLocks({ id: "s1", endsAt: end, preseason: false })!;
  test("locks count back from the season end; none in the preseason or without an end", () => {
    assert.equal(locks.rosterLockAt, end - SEASON_RULES.ROSTER_LOCK_DAYS * DAY);
    assert.equal(locks.walletLockAt, end - SEASON_RULES.WALLET_LOCK_DAYS * DAY);
    assert.equal(locks.reauthFromAt, end - SEASON_RULES.REAUTH_FROM_DAYS * DAY);
    assert.equal(seasonLocks({ id: "s1", endsAt: end, preseason: true }), null);
    assert.equal(seasonLocks({ id: "s1", endsAt: null, preseason: false }), null);
    assert.equal(inMergeLock(locks, locks.rosterLockAt - 1), false);
    assert.equal(inMergeLock(locks, locks.rosterLockAt), true);
    assert.equal(inMergeLock(locks, end + SEASON_RULES.FINAL_DAYS * DAY), false, "after the payout");
  });
  test("payout address always, guild actions only from T−30; fresh = a sign-in less than REAUTH_FRESH_MS ago", () => {
    assert.equal(reauthRequired("payout_dest", null, 0), true);
    assert.equal(reauthRequired("guild_leave", locks, locks.reauthFromAt - 1), false);
    assert.equal(reauthRequired("guild_kick", locks, locks.reauthFromAt), true);
    assert.equal(reauthRequired("guild_disband", null, Date.now()), false);
    assert.equal(guildReauthAction("transfer"), "guild_transfer");
    assert.equal(guildReauthAction("invite"), null);
    const now = 1_000_000_000;
    assert.equal(freshAuth({ authAt: now - SEASON_RULES.REAUTH_FRESH_MS + 1 }, now), true);
    assert.equal(freshAuth({ authAt: now - SEASON_RULES.REAUTH_FRESH_MS }, now), false);
    assert.equal(freshAuth({}, now), false);
    assert.equal(freshAuth(null, now), false);
  });
  test("a wallet signature re-confirms only for a wallet linked no later than the session's sign-in or re-auth", () => {
    const authAt = 1_000_000_000;
    assert.equal(walletReauthCounts(authAt - 86_400_000, { authAt }), true, "linked before this session signed in");
    assert.equal(walletReauthCounts(authAt, { authAt }), true);
    assert.equal(walletReauthCounts(authAt + 1, { authAt }), false, "linked by this very session (a thief's wallet)");
    assert.equal(walletReauthCounts(0, {}), false, "a session without authAt re-confirms another way");
    assert.equal(walletReauthCounts(Number.NaN, { authAt }), false);
  });
});

describe("ban cache (GS §8.4)", () => {
  test("a shorter ban noted in this process never shortens a longer one", async () => {
    const empty = { execute: async () => ({ rows: [] }) } as unknown as Parameters<typeof isBanned>[0];
    const now = 1_000_000_000;
    const u = "00000000-0000-4000-8000-0000000000aa";
    resetSessionGate();
    assert.equal(await isBanned(empty, u, now), false);
    // Checked within INTEGRITY.SESSION_CACHE_MS of the load (no reload from the database in between).
    const t = (ms: number) => now + Math.min(ms, INTEGRITY.SESSION_CACHE_MS - 1);
    noteBan(u, null);
    noteBan(u, t(5_000));
    assert.equal(await isBanned(empty, u, t(10_000)), true, "the permanent ban stays past the short one's end");
    noteUnban(u);
    assert.equal(await isBanned(empty, u, t(10_000)), false);
    noteBan(u, t(20_000));
    noteBan(u, t(5_000));
    assert.equal(await isBanned(empty, u, t(10_000)), true, "the later end wins");
    resetSessionGate();
  });
});

describe("quest SPOILS faucet (GS §8.9)", () => {
  test("a spend is paid by quest SPOILS first; only the rest feeds the pool", () => {
    assert.equal(faucetCovered(0n, 100n, 0n), 0n, "no quest SPOILS: all of it is own money");
    assert.equal(faucetCovered(0n, 100n, 300n), 100n);
    assert.equal(faucetCovered(250n, 100n, 300n), 50n, "the part above received_base is own money");
    assert.equal(faucetCovered(400n, 100n, 300n), 0n);
  });
  test("the skipped pool part moves to the owner split; the total never changes", () => {
    const splits = [
      { kind: "owner" as const, wallet: null, bps: 5000, amount: "500" },
      { kind: "pool" as const, wallet: null, bps: 5000, amount: "500" },
    ];
    const out = moveToOwner(splits, 200n);
    assert.deepEqual(out.map((s) => s.amount), ["700", "300"]);
    assert.deepEqual(moveToOwner(splits, 0n).map((s) => s.amount), ["500", "500"]);
    assert.deepEqual(moveToOwner(splits, 900n).map((s) => s.amount), ["1000", "0"], "never more than the pool part");
    const noOwner = moveToOwner([{ kind: "pool", wallet: null, bps: 10000, amount: "100" }], 40n);
    assert.deepEqual(noOwner.map((s) => [s.kind, s.amount]), [["pool", "60"], ["owner", "40"]]);
  });
});

describe("admin writers (GS §8.6)", () => {
  const vlad = "11111111-2222-4333-8444-555555555555";
  test("INTEGRITY_WRITERS: uuids only; everyone else reads", () => {
    assert.deepEqual([...integrityWriters({ INTEGRITY_WRITERS: ` ${vlad.toUpperCase()}, nope ,` })], [vlad]);
    assert.equal(isIntegrityWriter({ id: vlad }, { INTEGRITY_WRITERS: vlad }), true);
    assert.equal(isIntegrityWriter({ id: vlad }, {}), false);
  });
  test("a non-writer admin gets 403 read_only", async () => {
    const prev = process.env.INTEGRITY_WRITERS;
    process.env.INTEGRITY_WRITERS = vlad;
    try {
      assert.equal(writerOnly({ id: vlad, nickname: "vlad" }), null);
      const r = writerOnly({ id: "99999999-2222-4333-8444-555555555555", nickname: "other" })!;
      assert.equal(r.status, 403);
      assert.equal(((await r.json()) as { error: string }).error, "read_only");
    } finally {
      if (prev === undefined) delete process.env.INTEGRITY_WRITERS;
      else process.env.INTEGRITY_WRITERS = prev;
    }
  });
});

describe("flag windows and pins", () => {
  test("window keys and the pair subject", () => {
    assert.equal(dayKey(Date.UTC(2026, 9, 14, 23)), "d:2026-10-14");
    assert.equal(weekKey(Date.UTC(2026, 9, 14)), "w:2026-10-12", "Monday of the UTC week");
    assert.equal(weekKey(Date.UTC(2026, 9, 12)), "w:2026-10-12");
    assert.equal(pairSubject("B", "a"), "a:b");
    assert.equal(windowStart("w:2026-10-12", 0), Date.UTC(2026, 9, 12));
  });
  test("a flag pin lasts to the season end + FLAG_PIN_DAYS (no end: the replay's life + FLAG_PIN_DAYS)", () => {
    const end = Date.UTC(2027, 0, 31);
    assert.equal(flagPinUntil(end, 0).getTime(), end + INTEGRITY.REPLAYS.FLAG_PIN_DAYS * DAY);
    assert.equal(flagPinUntil(null, 1000).getTime(), 1000 + (INTEGRITY.REPLAYS.RETENTION_DAYS + INTEGRITY.REPLAYS.FLAG_PIN_DAYS) * DAY);
  });
});

describe("exit telemetry in the report (A-11)", () => {
  const report = {
    matchId: "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
    userId: "7f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
    exit: "extract",
    atMs: 1000,
    kills: 0,
    level: 3,
    extracted: [],
    lost: [],
    destroyed: [],
    stats: {},
  };
  const telemetry = { v: 1, inputs: 10, msgs: 5, inputSigmaMs: 3.2, inputSpanMs: 400, aimDistinct: 7, reactions: 1, reactionMedianMs: 250, acc: [{ w: "rifle", shots: 4, hits: [1, 0, 0] }], activeMs: 500, dcAfterHit: 0, route: [1, 2] };
  test("valid telemetry rides along", () => {
    const r = playerExitReportSchema.safeParse({ ...report, telemetry });
    assert.ok(r.success);
    assert.deepEqual(r.data.telemetry, telemetry);
  });
  test("malformed telemetry is dropped and the exit still parses; an older server sends none", () => {
    for (const bad of [{ ...telemetry, v: 2 }, { ...telemetry, route: Array(INTEGRITY.TELEMETRY.ROUTE_MAX + 1).fill(1) }, { ...telemetry, extra: 1 }, "x"]) {
      const r = playerExitReportSchema.safeParse({ ...report, telemetry: bad });
      assert.ok(r.success, JSON.stringify(bad).slice(0, 40));
      assert.equal(r.data.telemetry, undefined);
    }
    const r = playerExitReportSchema.safeParse(report);
    assert.ok(r.success);
    assert.equal(r.data.telemetry, undefined);
  });
});
