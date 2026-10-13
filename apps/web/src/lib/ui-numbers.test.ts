/**
 * UI numbers grep test (docs/HEX_WORLD.md §0, docs/HEX_WORLD_PLAN.md §0.4): numbers of the rules —
 * caps, limits, prices, timers — come from the rules book in @extract/shared (world-rules,
 * resource-events, tile-loot, season-rules, guild-base, chat) and are formatted at render time.
 * A digit written by hand in a JSX string is a second copy of a rule that drifts from the book.
 *
 * Registry: a package that builds UI on the rules appends its component files to CHECKED (one line
 * each, like the other registries of the plan). Exceptions that are not rules (an HTTP code, a
 * product name with a digit) go to ALLOW with the exact text, per file.
 *
 * What is checked: JSX text, string literals of UI attributes (title, aria-label, placeholder, alt,
 * label) and string / template literals rendered directly in JSX (`{"…"}`, `{ok ? "…" : "…"}`).
 * Time formatters and numbers read from the book are expressions, never literals, so they pass.
 * Run: apps/game-server/node_modules/.bin/tsx --test src/lib/ui-numbers.test.ts (from apps/web).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Component files under the rule (paths from apps/web). Append-only registry. */
export const CHECKED: readonly string[] = [
  // "src/components/menu/panels/guild-base-tab.tsx",   // WP-12
  // "src/components/menu/panels/leaderboards-panel.tsx", // WP-15
];

/** Allowed literal texts per file (exact, trimmed). */
export const ALLOW: Readonly<Record<string, readonly string[]>> = {};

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

test("ui numbers: registered UI files carry no hand-written rule numbers", () => {
  for (const rel of CHECKED) {
    const p = join(webRoot, rel);
    assert.ok(existsSync(p), `${rel}: registered in ui-numbers.test.ts but missing`);
    const hits = uiDigitHits(readFileSync(p, "utf8"), rel, ALLOW[rel] ?? []);
    assert.deepEqual(hits, [], `${rel}: numbers must come from the rules book (@extract/shared)`);
  }
  for (const rel of Object.keys(ALLOW)) assert.ok(CHECKED.includes(rel), `ALLOW entry for an unregistered file: ${rel}`);
});
