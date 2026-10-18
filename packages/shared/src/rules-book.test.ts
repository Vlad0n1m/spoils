import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { RULES_BOOK, canonicalJson, rulesCanonicalJson } from "./rules-book.js";
import { SEASON_RULES_V } from "./season-rules.js";
import { WORLD_RULES_V } from "./world-rules.js";

test("rules book: canonical JSON sorts keys, keeps arrays, drops functions, refuses non-finite numbers", () => {
  assert.equal(canonicalJson({ b: 1, a: [3, { d: 1, c: "x" }], f: () => 1, u: undefined }), '{"a":[3,{"c":"x","d":1}],"b":1}');
  assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
  assert.throws(() => canonicalJson({ x: Infinity }), /non-finite/);
  assert.equal(canonicalJson(10n), '"10"');
});

test("rules book: both parts serialise, carry their versions and are stable", () => {
  const world = rulesCanonicalJson("world");
  const season = rulesCanonicalJson("season");
  assert.ok(world.length > 1_000 && season.length > 1_000);
  assert.equal(RULES_BOOK.world.version, WORLD_RULES_V);
  assert.equal(RULES_BOOK.season.version, SEASON_RULES_V);
  assert.equal(rulesCanonicalJson("world"), world);
  assert.ok(rulesCanonicalJson().includes(world));
  // Every number of the book is finite (the canonical JSON would throw otherwise).
  assert.doesNotThrow(() => rulesCanonicalJson());
});

test("rules book: every exported constant of the rule modules is in the book (the hash covers it)", async () => {
  const parts: Array<[keyof typeof RULES_BOOK, Record<string, unknown>]> = [
    ["world", await import("./world-rules.js")],
    ["world", await import("./resource-events.js")],
    ["world", await import("./tile-loot.js")],
    ["world", await import("./chat.js")],
    ["world", await import("./map/hex/coords.js")],
    ["world", await import("./map/hex/layout.js")],
    ["world", await import("./map/hex/schedule.js")],
    ["world", await import("./map/hex/open-level.js")],
    ["world", await import("./map/hex/shape.js")],
    ["season", await import("./season-rules.js")],
    ["season", await import("./guild-base.js")],
    ["season", await import("./integrity-rules.js")],
  ];
  const versions = new Set([WORLD_RULES_V, SEASON_RULES_V]);
  const missing: string[] = [];
  for (const [part, mod] of parts) {
    const book = RULES_BOOK[part] as Record<string, unknown>;
    for (const [name, value] of Object.entries(mod)) {
      if (typeof value === "function" || (typeof value === "string" && versions.has(value) && /_V$/.test(name))) continue;
      if (book[name] !== value) missing.push(`${part}.${name}`);
    }
  }
  assert.deepEqual(missing, []);
});

/** Rule modules whose label strings are checked for typed numbers. */
const RULE_MODULES = [
  "world-rules", "resource-events", "tile-loot", "season-rules", "guild-base", "chat", "integrity-rules", "rules-book",
  "map/hex/coords", "map/hex/layout", "map/hex/schedule", "map/hex/open-level", "map/hex/shape",
];

/**
 * Strings of the rule modules that carry a digit and read like text (a space and a word) but are not
 * a rule number. Empty: every label builds its numbers (tiers too, through tierName).
 */
const LABEL_DIGITS_ALLOW: ReadonlySet<string> = new Set([]);

/** Literal string parts (strings and template pieces) of a source with a digit, a space and a word. */
function labelDigitLiterals(source: string): Array<{ line: number; text: string }> {
  const sf = ts.createSourceFile("m.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: Array<{ line: number; text: string }> = [];
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isLiteralTypeNode(n)) return;
    let text: string | null = null;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) text = n.text;
    if (text !== null && /\d/.test(text) && /[A-Za-z]{2,}/.test(text) && /\s/.test(text.trim()) && !LABEL_DIGITS_ALLOW.has(text)) {
      out.push({ line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, text });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

test("rules book: no label of a rule module types a rule number — labels read it from the constants", () => {
  const read = (m: string) => readFileSync(fileURLToPath(new URL(`./${m}.ts`, import.meta.url)), "utf8");
  const hits = RULE_MODULES.flatMap((m) => labelDigitLiterals(read(m)).map((h) => `${m}.ts:${h.line} ${JSON.stringify(h.text)}`));
  assert.deepEqual(hits, []);
  // The checker sees a typed number (as the old ZERO_REASON_LABEL had) and lets a built one, an id or a time key through.
  const probe = `const L = { level: "Below level 5", ok: \`Below level \${R.MIN_LEVEL} now\`, id: "warn10", at: "00:05", rule: "P-12" };`;
  assert.deepEqual(labelDigitLiterals(probe).map((h) => h.text), ["Below level 5"]);
});

// ---------------------------------------------------------------- spec names ↔ the book

/** Roots of `ROOT.KEY` names in the specs that are protocol, map or item codes, not rule numbers. */
const CODE_ROOTS: ReadonlySet<string> = new Set(["C2S", "S2C", "CLOSE_CODES", "WORLD_JOIN_ERR", "TERRAIN", "ITEM_DEFS"]);
/**
 * Old names the specs cite on purpose as NOT the rule: the Steppe's size (HW §6.1), a constant loot v2
 * removes (§10.1), the Steppe numbers WP-3 replaces by the book (§10.4, §10.10; the plan's TRANSITION),
 * the preseason's season id `s0` of WP-1's season.ts (GS §1 — an id, not a rule number).
 */
const NOT_RULES: ReadonlySet<string> = new Set(["WORLD.BLOCKS", "DROP.POOL_MAX", "CONTAINER.ROLLS", "EVENT_BUDGET.JUNK_CR", "SEASON.PRESEASON_ID"]);

/** Backticked `ROOT.KEY…` names of a spec (root in upper snake case; file names skipped). */
export function specConstantNames(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.replace(/```[\s\S]*?```/g, "").matchAll(/`([^`]+)`/g)) {
    for (const r of m[1]!.matchAll(/(?<![\w.])([A-Z][A-Z0-9_]*(?:\.[A-Za-z0-9_]+)+)/g)) {
      if (!/\.md$/.test(r[1]!)) out.add(r[1]!);
    }
  }
  return [...out];
}

/** Does `ROOT.a.b` resolve in the book: an object of a part walked by keys, or a qualified EXTERNAL key? */
function inBook(name: string): boolean {
  for (const part of Object.values(RULES_BOOK) as Array<Record<string, unknown>>) {
    if (Object.prototype.hasOwnProperty.call(part.EXTERNAL as object, name)) return true;
    const [root, ...path] = name.split(".");
    let v: unknown = part[root!];
    if (v === undefined || root === "EXTERNAL") continue;
    let ok = true;
    for (const k of path) {
      if (v !== null && typeof v === "object" && Object.prototype.hasOwnProperty.call(v, k)) v = (v as Record<string, unknown>)[k];
      else {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

test("rules book: every constant name the specs cite is in the book (the hash covers it) or a code", (t) => {
  const specs = ["HEX_WORLD.md", "GUILD_SEASON_RULES.md"].map((f) => {
    const p = fileURLToPath(new URL(`../../../docs/${f}`, import.meta.url));
    const text = existsSync(p) ? readFileSync(p, "utf8") : "";
    return [f, text.includes("rules-book") ? text : null] as const;
  });
  if (specs.some(([, x]) => x === null)) {
    t.skip("docs/ predate the rules book (the specs never mention rules-book)");
    return;
  }
  const unknown = specs.flatMap(([f, text]) =>
    specConstantNames(text!)
      .filter((n) => !CODE_ROOTS.has(n.split(".")[0]!) && !NOT_RULES.has(n) && !inBook(n))
      .map((n) => `${f}: ${n}`),
  );
  assert.deepEqual(unknown, [], "rename in the spec or the code, or add an older module's number to EXTERNAL");
  const cited = new Set(specs.flatMap(([, text]) => specConstantNames(text!)));
  const unused = [...NOT_RULES].filter((n) => !cited.has(n));
  assert.deepEqual(unused, [], "NOT_RULES entries no longer in the specs");
});

test("rules book: the spec-name checker reads names, walks the book and the EXTERNAL keys", () => {
  assert.deepEqual(specConstantNames("`OIL.PER_ROUND_DIV` / `PER_HOLDER`, `GEN.SITE_BASE`, `docs/HEX_WORLD.md`, `GUILD.LEAVE_COOLDOWN_MS` (12 ч), `x.Y`"), [
    "OIL.PER_ROUND_DIV", "GEN.SITE_BASE", "GUILD.LEAVE_COOLDOWN_MS",
  ]);
  assert.ok(inBook("OIL.PER_ROUND_DIV") && inBook("SEASON_RULES.PVP.LEGIT_MIN_POINTS") && inBook("CHAT.CHANNELS.guild.deletedKeepMs"));
  assert.ok(inBook("NPC.MAX_PER_RAID") && inBook("GUILD.LEAVE_COOLDOWN_MS") && inBook("XP.MIN_ONMAP_MS"));
  for (const gone of ["OIL.PER_ROUND", "SEASON_RULES.PVP_GUILD_LEGIT_MIN", "SEASON_RULES.ROW_CAP.EXTRACT", "CR_FLOW.RATION_CR_EQ_MAX", "CHAT.OFFICER_DELETE_KEEP_MS", "RES_MECH.LAB.RESET_MS", "RES_EVENTS.CAP_RULE"]) {
    assert.equal(inBook(gone), false, gone);
  }
});

test("rules book: EXTERNAL holds the older modules' values the specs cite", async () => {
  const { WORLD } = await import("./constants.js");
  const { NPC, POI_GARRISON } = await import("./npc.js");
  const { XP } = await import("./economy.js");
  const { GUILD } = await import("./guild.js");
  assert.deepEqual(RULES_BOOK.world.EXTERNAL, {
    "WORLD.CYCLE_MS": WORLD.CYCLE_MS, "WORLD.EXTRACT_ARM_MS": WORLD.EXTRACT_ARM_MS, "NPC.MAX_PER_RAID": NPC.MAX_PER_RAID,
    // The post clearances and squads the hex tile generator keeps from the Steppe (HW §6.2, §6.5).
    "NPC.SPAWN_CLEAR_PX": NPC.SPAWN_CLEAR_PX, "NPC.EXTRACT_CLEAR_PX": NPC.EXTRACT_CLEAR_PX,
    "NPC.ROAD_CAMP_ZONE_CLEAR_PX": NPC.ROAD_CAMP_ZONE_CLEAR_PX, "NPC.ROAD_CAMP_SEP_PX": NPC.ROAD_CAMP_SEP_PX,
    "NPC.POST_MIN_SEP_PX": NPC.POST_MIN_SEP_PX,
    "POI_GARRISON.SPAWN_CLEAR_PX": POI_GARRISON.SPAWN_CLEAR_PX, "POI_GARRISON.SQUAD_MAX": POI_GARRISON.SQUAD_MAX,
  });
  assert.deepEqual(RULES_BOOK.season.EXTERNAL, { "XP.MIN_ONMAP_MS": XP.MIN_ONMAP_MS, "GUILD.LEAVE_COOLDOWN_MS": GUILD.LEAVE_COOLDOWN_MS, "GUILD.MAX_MEMBERS": GUILD.MAX_MEMBERS });
  assert.equal(RULES_BOOK.season.EXTERNAL["GUILD.LEAVE_COOLDOWN_MS"], 12 * 3_600_000);
  assert.equal(RULES_BOOK.world.EXTERNAL["NPC.MAX_PER_RAID"], 140);
  assert.ok(rulesCanonicalJson("season").includes('"GUILD.LEAVE_COOLDOWN_MS":43200000'));
});
