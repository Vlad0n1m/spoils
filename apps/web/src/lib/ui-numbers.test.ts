/**
 * UI numbers grep test (docs/HEX_WORLD.md §0, docs/HEX_WORLD_PLAN.md §0.4): numbers of the rules —
 * caps, limits, prices, timers — come from the rules book in @extract/shared (world-rules,
 * resource-events, tile-loot, season-rules, guild-base, chat) and are formatted at render time.
 * A digit written by hand in a JSX string is a second copy of a rule that drifts from the book.
 *
 * Which files (no opt-in needed — a UI package cannot forget to register):
 * 1. Automatic: every .tsx under src/ that imports a value of a rule module from @extract/shared
 *    (the export names are read from the module sources, so a new rule export is covered at once).
 * 2. PLANNED: the new UI files the plan names for WP-9/10/12/14/15 — checked from the moment they
 *    exist, even before they import the book (a rule number typed by hand imports nothing).
 * 3. CHECKED: any other file a package wants under the rule (must exist).
 * Exceptions that are not rules (an HTTP code, a product name with a digit) go to ALLOW with the
 * exact text, per file.
 *
 * What is checked: JSX text, string literals of UI attributes (title, aria-label, placeholder, alt,
 * label) and string / template literals rendered directly in JSX (`{"…"}`, `{ok ? "…" : "…"}`).
 * Time formatters and numbers read from the book are expressions, never literals, so they pass.
 * Run: `pnpm --filter web test` (also part of `pnpm -r test`); the script runs only this file —
 * the DB-backed web suite keeps its own command (DATABASE_URL, HEX_WORLD_PLAN.md).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const repoRoot = join(webRoot, "..", "..");

/** New UI files of the hex-world packages (HEX_WORLD_PLAN.md §1), checked as soon as they exist. */
export const PLANNED: readonly string[] = [
  "src/components/menu/world-panel.tsx", // WP-9
  "src/components/menu/server-picker.tsx", // WP-9
  "src/components/menu/hex-map.tsx", // WP-9
  "src/components/menu/panels/guild-donate-dialog.tsx", // WP-10
  "src/components/menu/panels/guild-base-tab.tsx", // WP-12
  "src/components/menu/chat-dock.tsx", // WP-14
  "src/components/menu/panels/guild-contribution-tab.tsx", // WP-15
  "src/components/menu/season-pass-dialog.tsx", // WP-15
  "src/app/season/rules/page.tsx", // WP-15
];

/** Other component files under the rule (paths from apps/web; must exist). Append-only registry. */
export const CHECKED: readonly string[] = [];

/** Allowed literal texts per file (exact, trimmed). */
export const ALLOW: Readonly<Record<string, readonly string[]>> = {};

/** Rule modules of @extract/shared whose values a UI file may import. */
const RULE_MODULES = ["world-rules", "resource-events", "tile-loot", "season-rules", "guild-base", "chat", "rules-book"];

/** Value export names of the rule modules (const / function / class), read from their sources. */
export function ruleExportNames(): Set<string> {
  const names = new Set<string>(["extractPointsV1"]);
  for (const m of RULE_MODULES) {
    const file = join(repoRoot, "packages", "shared", "src", `${m}.ts`);
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const st of sf.statements) {
      const exported = ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some((x) => x.kind === ts.SyntaxKind.ExportKeyword);
      if (!exported) continue;
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) names.add(d.name.text);
      } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) names.add(st.name.text);
    }
  }
  return names;
}

/** Value names a TSX source imports from @extract/shared (type-only imports skipped). */
export function sharedValueImports(source: string, fileName = "x.tsx"): string[] {
  if (!source.includes("@extract/shared")) return [];
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (!st.moduleSpecifier.text.startsWith("@extract/shared")) continue;
    const clause = st.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const nb = clause.namedBindings;
    if (nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements) if (!el.isTypeOnly) out.push((el.propertyName ?? el.name).text);
    } else if (nb && ts.isNamespaceImport(nb)) out.push("*");
  }
  return out;
}

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && !e.name.startsWith(".")) out.push(...tsxFiles(p));
    } else if (e.name.endsWith(".tsx") && !e.name.endsWith(".test.tsx")) out.push(p);
  }
  return out;
}

/** Every file under the rule now: automatic (imports a rule value), PLANNED that exist, CHECKED. */
export function filesUnderRule(): { files: string[]; auto: string[]; pendingPlanned: string[] } {
  const rules = ruleExportNames();
  const auto = tsxFiles(join(webRoot, "src"))
    .map((p) => relative(webRoot, p).split(sep).join("/"))
    .filter((rel) => sharedValueImports(readFileSync(join(webRoot, rel), "utf8"), rel).some((n) => n === "*" || rules.has(n)))
    .sort();
  const planned = PLANNED.filter((rel) => existsSync(join(webRoot, rel)));
  const pendingPlanned = PLANNED.filter((rel) => !planned.includes(rel));
  const files = [...new Set([...auto, ...planned, ...CHECKED])].sort();
  return { files, auto, pendingPlanned };
}

/** Attributes whose string value is shown to the player. */
const UI_ATTRS = new Set(["title", "aria-label", "placeholder", "alt", "label"]);

export interface DigitHit {
  line: number;
  text: string;
}

function literalTexts(e: ts.Expression, out: Array<{ node: ts.Node; text: string }>): void {
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) out.push({ node: e, text: e.text });
  else if (ts.isTemplateExpression(e)) {
    out.push({ node: e.head, text: e.head.text });
    for (const s of e.templateSpans) out.push({ node: s.literal, text: s.literal.text });
  } else if (ts.isConditionalExpression(e)) {
    literalTexts(e.whenTrue, out);
    literalTexts(e.whenFalse, out);
  } else if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.BarBarToken || e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)) {
    literalTexts(e.left, out);
    literalTexts(e.right, out);
  } else if (ts.isParenthesizedExpression(e)) literalTexts(e.expression, out);
}

/** Hand-written digits in the UI strings of a TSX source. */
export function uiDigitHits(source: string, fileName = "x.tsx", allow: readonly string[] = []): DigitHit[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: Array<{ node: ts.Node; text: string }> = [];
  const visit = (n: ts.Node): void => {
    if (ts.isJsxText(n)) found.push({ node: n, text: n.text });
    else if (ts.isJsxAttribute(n)) {
      const name = n.name.getText(sf);
      if (UI_ATTRS.has(name) && n.initializer) {
        if (ts.isStringLiteral(n.initializer)) found.push({ node: n.initializer, text: n.initializer.text });
        else if (ts.isJsxExpression(n.initializer) && n.initializer.expression) literalTexts(n.initializer.expression, found);
      }
      return;
    } else if (ts.isJsxExpression(n) && n.expression && (ts.isJsxElement(n.parent) || ts.isJsxFragment(n.parent))) {
      literalTexts(n.expression, found);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const hits: DigitHit[] = [];
  for (const f of found) {
    const text = f.text.replace(/\s+/g, " ").trim();
    if (!/\d/.test(text) || allow.includes(text)) continue;
    hits.push({ line: sf.getLineAndCharacterOfPosition(f.node.getStart(sf)).line + 1, text });
  }
  return hits;
}

test("ui numbers: the checker flags hand-written digits in JSX and lets formatted values through", () => {
  const src = `
    export function X({ ms, ok, n }: { ms: number; ok: boolean; n: number }) {
      return (
        <div className="w-10 p-4" data-x="12">
          <p>Wipe in 10 min</p>
          <p>{\`Gate ready in \${fmt(ms)}\`}</p>
          <p title="Level 3">Lv</p>
          <p>{ok ? "Top 3" : "Out"}</p>
          <p>Tier {n}</p>
          <p>{"Pump quota reached"}</p>
          <span aria-label={ok ? "Open" : "Closed in 5:00"} />
          <p>404</p>
        </div>
      );
    }`;
  const hits = uiDigitHits(src, "x.tsx", ["404"]);
  assert.deepEqual(hits.map((h) => h.text), ["Wipe in 10 min", "Level 3", "Top 3", "Closed in 5:00"]);
  assert.ok(hits.every((h) => h.line > 1));
  assert.deepEqual(uiDigitHits(`const a = <p>{TILE.CYCLE_MS / 60_000} min</p>;`), []);
});

test("ui numbers: rule modules and imports are found the way the automatic registry needs", () => {
  const rules = ruleExportNames();
  for (const n of ["GATE", "gateDenyLabel", "SEASON_RULES", "prizeSplit", "RES_EVENTS", "BASE", "CHAT", "RULES_BOOK", "stakeCentsOf", "extractPointsV1"]) {
    assert.ok(rules.has(n), `rule export ${n}`);
  }
  assert.ok(!rules.has("TileTier"), "types are not values");
  const src = `
    import { GATE, type GateEntry } from "@extract/shared";
    import type { TileTier } from "@extract/shared";
    import { WORLD as W } from "@extract/shared";
    import { thing } from "./local";`;
  assert.deepEqual(sharedValueImports(src), ["GATE", "WORLD"]);
  assert.deepEqual(sharedValueImports(`import * as S from "@extract/shared";`), ["*"]);
});

test("ui numbers: UI files under the rule carry no hand-written rule numbers", (t) => {
  for (const rel of CHECKED) assert.ok(existsSync(join(webRoot, rel)), `${rel}: registered in ui-numbers.test.ts but missing`);
  const { files, pendingPlanned } = filesUnderRule();
  for (const rel of Object.keys(ALLOW)) assert.ok(files.includes(rel) || PLANNED.includes(rel), `ALLOW entry for a file not under the rule: ${rel}`);
  if (pendingPlanned.length > 0) t.diagnostic(`planned, not created yet: ${pendingPlanned.join(", ")}`);
  t.diagnostic(`files under the rule: ${files.length}`);
  for (const rel of files) {
    const hits = uiDigitHits(readFileSync(join(webRoot, rel), "utf8"), rel, ALLOW[rel] ?? []);
    assert.deepEqual(hits, [], `${rel}: numbers must come from the rules book (@extract/shared) or go to ALLOW`);
  }
});
