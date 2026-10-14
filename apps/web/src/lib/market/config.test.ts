/** Pure tests: apps/game-server/node_modules/.bin/tsx --test src/lib/market/config.test.ts (from apps/web) */
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatMinor, minorToText } from "./config";
import { defOfTemplate, templateCat, templateLabel } from "./templates";

test("minor units format with thousands separators and a currency label", () => {
  assert.equal(minorToText(0n), "0.00");
  assert.equal(minorToText("5"), "0.05");
  assert.equal(minorToText(123456789n), "1 234 567.89");
  assert.equal(minorToText(-250n), "−2.50");
  assert.match(formatMinor(1250n), /^12\.50 \S+$/);
  assert.equal(minorToText("not a number"), "0.00");
});

test("template helpers", () => {
  assert.equal(defOfTemplate("weapon:rifle:2"), "rifle");
  assert.equal(defOfTemplate("armor:3"), "armor_3");
  assert.equal(defOfTemplate("backpack:1"), "backpack_1");
  assert.equal(templateLabel("weapon:sniper:3"), "Sniper rifle · Legendary");
  assert.equal(templateLabel("backpack:3"), "Raid pack");
  assert.equal(templateCat("armor:2"), "armor");
  assert.equal(templateCat("junk_gpu"), null);
});
