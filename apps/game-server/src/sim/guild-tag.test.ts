/**
 * Guild tags in the raid (docs/GUILDS.md "В рейде"): the admitted entry's tag reaches Player.guild,
 * the kill feed and the death recap; guildmates stay hostile (no party: damage applies).
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/game-server/src/sim/guild-tag.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { damagePlayer } from "./combat.js";
import { enter, testMap, worldMatch } from "./test-utils.js";

test("the entry's guild tag → Player.guild, KillMsg tags and the recap; guildmates still take damage", () => {
  const { m } = worldMatch({ map: testMap() });
  const a = enter(m, "alpha", { guild: "SPL" });
  const b = enter(m, "bravo", { guild: "SPL" });
  const c = enter(m, "charlie");
  assert.equal(a.pub.guild, "SPL");
  assert.equal(c.pub.guild, "");
  m.drainEvents();

  // Same guild, no party: friendly fire stays on (guildmates are not allies).
  const hp = b.pub.hp;
  damagePlayer(m, b, 10, a, "pistol", 0, 0);
  assert.ok(b.pub.hp < hp, "a guildmate's hit lands");

  b.pub.hp = 5;
  damagePlayer(m, b, 20, a, "pistol", 0, 0);
  const kill = m.drainEvents().find((e) => e.type === "kill");
  assert.ok(kill && kill.type === "kill");
  assert.equal(kill.msg.killerTag, "SPL");
  assert.equal(kill.msg.victimTag, "SPL");
  assert.equal(b.recap?.killer.tag, "SPL");

  c.pub.hp = 5;
  damagePlayer(m, c, 20, a, "pistol", 0, 0);
  const k2 = m.drainEvents().find((e) => e.type === "kill");
  assert.ok(k2 && k2.type === "kill");
  assert.equal(k2.msg.victimTag, undefined, "no guild, no tag");
});
