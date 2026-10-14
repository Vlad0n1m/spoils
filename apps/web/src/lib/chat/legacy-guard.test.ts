/**
 * Nothing but migration 040 and the schema touches the old guild chat tables (WP-14, docs/HEX_WORLD.md §11.6):
 * after 040 the guild chat is the `guild:<id>` channel of chat_messages, and a line written to guild_chat — or an
 * unread count read from it — never reaches a player. Branches that still carry the old code (WP-12 moved the
 * system lines into lib/guild/members.ts) must point it at lib/chat/membership.ts (postGuildSystem,
 * dropGuildChat, mergeChat) and lib/chat/channels.ts (guildUnreadSql) when they merge; this test fails until
 * they do. Comment lines do not count.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/chat/legacy-guard.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "../..");
/** The old tables by their SQL and Drizzle names. */
export const LEGACY_RE = /\bguild_chat(?:_reports)?\b|\bguildChat(?:Reports)?\b/;
/** Files allowed to name them: the schema (the tables stay until shell build #1) and the 040 test. */
const ALLOWED = new Set(["db/schema.ts", "lib/chat/chat-db.test.ts", "lib/chat/legacy-guard.test.ts"]);

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* sources(p);
    else if (/\.(ts|tsx|mts)$/.test(name)) yield p;
  }
}

const isComment = (line: string): boolean => /^\s*(\/\/|\*|\/\*)/.test(line);

/** `file:line` of every live (non-comment) mention of the old tables in `text`. */
export function legacyMentions(file: string, text: string): string[] {
  const out: string[] = [];
  text.split("\n").forEach((line, i) => {
    if (!isComment(line) && LEGACY_RE.test(line)) out.push(`${file}:${i + 1}`);
  });
  return out;
}

describe("the old guild chat tables (WP-14)", () => {
  test("the guard sees SQL and Drizzle names, not comments", () => {
    assert.deepEqual(legacyMentions("x.ts", "await tx.execute(sql`insert into guild_chat (guild_id) values (1)`);"), ["x.ts:1"]);
    assert.deepEqual(legacyMentions("x.ts", "db.select().from(guildChatReports)"), ["x.ts:1"]);
    assert.deepEqual(legacyMentions("x.ts", " * migration 040 moved guild_chat there\n// guild_chat"), []);
    assert.deepEqual(legacyMentions("x.ts", "select max(id) from chat_messages where channel = 'guild:' || $1"), []);
  });

  test("no live code reads or writes guild_chat / guild_chat_reports (use lib/chat/membership.ts, guildUnreadSql)", () => {
    const hits: string[] = [];
    for (const f of sources(SRC)) {
      const rel = relative(SRC, f).split("\\").join("/");
      if (ALLOWED.has(rel)) continue;
      hits.push(...legacyMentions(rel, readFileSync(f, "utf8")));
    }
    assert.deepEqual(hits, [], `still on the old guild chat tables: ${hits.join(", ")}`);
  });
});
