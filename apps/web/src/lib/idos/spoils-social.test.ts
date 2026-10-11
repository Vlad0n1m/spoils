/**
 * Social tasks, the pure rules: the catalog and its env gating, X URL validation, the oEmbed code
 * match, the visit timer, eligibility, grant ids, the Telegram helpers.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/idos/spoils-social.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SOCIAL_TASKS,
  SOCIAL_VISIT_WAIT_MS,
  configuredTasks,
  oembedAuthor,
  oembedHasCode,
  parseStartCommand,
  parseXStatusUrl,
  socialEnv,
  socialGrantId,
  socialIneligible,
  tgDeepLink,
  tgIsMember,
  visitRemainingMs,
  xCodeOf,
  xHandleOf,
  xIntentUrl,
} from "./spoils-social";
import type { SpoilsConfig } from "./spoils-rules";

const FULL_ENV = {
  SOCIAL_X_URL: "https://x.com/SpoilsGG",
  SOCIAL_TIKTOK_URL: "https://www.tiktok.com/@spoils",
  SOCIAL_YOUTUBE_URL: "https://youtube.com/@spoils",
  SOCIAL_TG_URL: "https://t.me/spoilsgg",
  SOCIAL_TG_CHAT_ID: "@spoilsgg",
  TELEGRAM_BOT_TOKEN: "123:abc",
  TELEGRAM_BOT_USERNAME: "@SpoilsBot",
};

test("catalog: 7 tasks, rewards 50 / 300, ids are the iDos quest ids", () => {
  assert.deepEqual(
    SOCIAL_TASKS.map((t) => [t.id, t.kind, t.reward]),
    [
      ["social_x_follow", "visit", 50],
      ["social_tiktok_follow", "visit", 50],
      ["social_youtube_sub", "visit", 50],
      ["social_idos_like", "visit", 50],
      ["social_idos_follow", "visit", 50],
      ["social_tg_join", "telegram", 300],
      ["social_x_post", "x_post", 300],
    ],
  );
});

test("catalog: a task hides while its URL env is empty; iDos tasks always show", () => {
  assert.deepEqual(configuredTasks({}).map((t) => t.id), ["social_idos_like", "social_idos_follow"]);
  assert.equal(configuredTasks(FULL_ENV).length, 7);
  // Telegram needs all four settings; the X post needs a handle in SOCIAL_X_URL.
  const noBot = configuredTasks({ ...FULL_ENV, TELEGRAM_BOT_TOKEN: "" }).map((t) => t.id);
  assert.ok(!noBot.includes("social_tg_join"));
  const badX = configuredTasks({ ...FULL_ENV, SOCIAL_X_URL: "https://x.com/intent/follow" }).map((t) => t.id);
  assert.ok(!badX.includes("social_x_post"));
  assert.ok(!configuredTasks({ SOCIAL_TIKTOK_URL: "javascript:alert(1)" }).some((t) => t.id === "social_tiktok_follow"));
});

test("env: social budget default 500; bot username without @", () => {
  assert.equal(socialEnv({}).dailyGrants, 500);
  assert.equal(socialEnv({ SPOILS_SOCIAL_DAILY_GRANTS: "20" }).dailyGrants, 20);
  assert.equal(socialEnv({ SPOILS_SOCIAL_DAILY_GRANTS: "0" }).dailyGrants, 0);
  assert.equal(socialEnv(FULL_ENV).tg?.botUsername, "SpoilsBot");
  assert.equal(socialEnv(FULL_ENV).xHandle, "SpoilsGG");
});

test("X profile handle", () => {
  assert.equal(xHandleOf("https://x.com/SpoilsGG"), "SpoilsGG");
  assert.equal(xHandleOf("https://twitter.com/spoils_gg/?s=20"), "spoils_gg");
  assert.equal(xHandleOf("https://x.com/i/status/1"), null);
  assert.equal(xHandleOf("http://x.com/a"), null);
});

test("X post URL validation", () => {
  assert.deepEqual(parseXStatusUrl("https://x.com/someone/status/1844012345678901234"), {
    statusId: "1844012345678901234",
    canonical: "https://twitter.com/someone/status/1844012345678901234",
  });
  assert.equal(parseXStatusUrl("https://twitter.com/a_b/status/123?s=46&t=xyz")!.statusId, "123");
  assert.equal(parseXStatusUrl(" https://mobile.twitter.com/a/status/55/photo/1 ")!.statusId, "55");
  assert.equal(parseXStatusUrl("https://x.com/i/web/status/77")!.canonical, "https://twitter.com/i/status/77");
  for (const bad of [
    "https://x.com/someone",
    "https://evil.com/x.com/a/status/1",
    "https://x.com.evil.com/a/status/1",
    "https://x.com/a/status/abc",
    "ftp://x.com/a/status/1",
    "https://x.com/a/status/1 https://other",
    42,
    null,
    `https://x.com/a/status/1?${"a".repeat(400)}`,
  ]) {
    assert.equal(parseXStatusUrl(bad), null, String(bad));
  }
});

test("oEmbed: the code must be in the post as a whole token", () => {
  const code = xCodeOf("11111111-2222-3333-4444-555555555555");
  const html = `<blockquote class="twitter-tweet"><p lang="en" dir="ltr">Looting in <a href="https://twitter.com/SpoilsGG">@SpoilsGG</a> <a href="https://t.co/x">https://t.co/x</a> ${code}</p>&mdash; Raider (@raider) <a href="https://twitter.com/raider/status/1">October 10, 2026</a></blockquote>\n`;
  assert.equal(oembedHasCode(html, code), true);
  assert.equal(oembedHasCode(html.replace(code, code.toLowerCase()), code), true);
  assert.equal(oembedHasCode(html.replace(code, `${code}X`), code), false);
  assert.equal(oembedHasCode(html.replace(code, "SPOILS-AAAAAA"), code), false);
  assert.equal(oembedHasCode(`<p>${code.slice(0, 7)}<b>${code.slice(7)}</b></p>`, code), false);
  assert.equal(oembedHasCode(undefined, code), false);
  assert.equal(oembedAuthor({ author_url: "https://twitter.com/Raider" }), "x.com/raider");
  assert.equal(oembedAuthor({ author_url: "https://evil.com/raider" }), null);
  assert.equal(oembedAuthor(null), null);
});

test("X code: stable per account, SPOILS-XXXXXX, differs across accounts; intent link carries it", () => {
  const a = xCodeOf("11111111-2222-3333-4444-555555555555");
  assert.match(a, /^SPOILS-[2-9A-HJ-NP-Z]{6}$/);
  assert.equal(xCodeOf("11111111-2222-3333-4444-555555555555"), a);
  assert.notEqual(xCodeOf("11111111-2222-3333-4444-555555555556"), a);
  const u = new URL(xIntentUrl(a, "SpoilsGG"));
  assert.equal(u.origin + u.pathname, "https://x.com/intent/post");
  const text = u.searchParams.get("text")!;
  assert.ok(text.includes(a) && text.includes("@SpoilsGG") && text.includes("https://spoils.gg"));
});

test("visit timer: verify after 30 s of server time", () => {
  const start = new Date("2026-10-10T12:00:00Z");
  assert.equal(SOCIAL_VISIT_WAIT_MS, 30_000);
  assert.equal(visitRemainingMs(start, start), 30_000);
  assert.equal(visitRemainingMs(start, new Date(start.getTime() + 29_001)), 999);
  assert.equal(visitRemainingMs(start, new Date(start.getTime() + 30_000)), 0);
  assert.equal(visitRemainingMs(start, new Date(start.getTime() + 99_000)), 0);
});

test("eligibility: on, linked, level, age", () => {
  const cfg: SpoilsConfig = { enabled: true, minLevel: 3, minAgeH: 24, dailyGrants: 300, awardKey: "k" };
  const now = new Date("2026-10-10T12:00:00Z");
  const old = new Date("2026-10-08T12:00:00Z");
  assert.equal(socialIneligible(cfg, { linked: true, level: 3, createdAt: old }, now), null);
  assert.equal(socialIneligible({ ...cfg, enabled: false }, { linked: true, level: 3, createdAt: old }, now), "disabled");
  assert.equal(socialIneligible(cfg, { linked: false, level: 9, createdAt: old }, now), "not_linked");
  assert.equal(socialIneligible(cfg, { linked: true, level: 2, createdAt: old }, now), "low_level");
  assert.equal(socialIneligible(cfg, { linked: true, level: 5, createdAt: new Date("2026-10-10T00:00:00Z") }, now), "too_new");
  // Default (Vlad 11.10): no age gate, a fresh level-1 account may start.
  assert.equal(socialIneligible({ ...cfg, minLevel: 1, minAgeH: 0 }, { linked: true, level: 1, createdAt: now }, now), null);
});

test("grant id", () => {
  assert.equal(socialGrantId("social_tg_join", "u1"), "social:social_tg_join:u1");
});

test("telegram: /start code, deep link, membership", () => {
  assert.equal(parseStartCommand("/start ABCD2345EFGH"), "ABCD2345EFGH");
  assert.equal(parseStartCommand("/start@SpoilsBot ABCD2345EFGH"), "ABCD2345EFGH");
  assert.equal(parseStartCommand("/start"), null);
  assert.equal(parseStartCommand("hello"), null);
  assert.equal(parseStartCommand("/start a b"), null);
  assert.equal(tgDeepLink("SpoilsBot", "ABC123"), "https://t.me/SpoilsBot?start=ABC123");
  for (const s of ["member", "administrator", "creator"]) assert.equal(tgIsMember({ status: s }), true);
  assert.equal(tgIsMember({ status: "restricted", is_member: true }), true);
  assert.equal(tgIsMember({ status: "restricted", is_member: false }), false);
  assert.equal(tgIsMember({ status: "left" }), false);
  assert.equal(tgIsMember({ status: "kicked" }), false);
  assert.equal(tgIsMember(null), false);
});
