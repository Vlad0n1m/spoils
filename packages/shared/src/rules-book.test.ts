import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
    ["season", await import("./season-rules.js")],
    ["season", await import("./guild-base.js")],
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
const RULE_MODULES = ["world-rules", "resource-events", "tile-loot", "season-rules", "guild-base", "chat", "rules-book"];

/**
 * Strings of the rule modules that carry a digit and read like text (a space and a word) but are not
 * a rule number: a tier name that is the tier's identity, not a tunable value.
 */
const LABEL_DIGITS_ALLOW: ReadonlySet<string> = new Set([
  "Maintenance — only toward T1", // GATE_STATE_LABEL DRAIN: the draining server sends players home, T1 is where home is
]);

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
