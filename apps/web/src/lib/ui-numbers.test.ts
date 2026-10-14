/**
 * UI numbers grep test (docs/HEX_WORLD.md §0, docs/HEX_WORLD_PLAN.md §0.4): numbers of the rules —
 * caps, limits, prices, timers — come from the rules book in @extract/shared (world-rules,
 * resource-events, tile-loot, season-rules, guild-base, chat) and are formatted at render time.
 * A digit written by hand in a UI string is a second copy of a rule that drifts from the book.
 *
 * Which files (no opt-in needed — a UI package cannot forget to register):
 * 1. Automatic: every UI file — .tsx under src/, .ts under src/game/ and src/components/ (the Pixi
 *    raid HUD, the feed ticker, event pills, the gate and wipe systems) — that imports a value of a
 *    rule module from @extract/shared (export names are read from the module sources, so a new
 *    rule export is covered at once).
 * 2. PLANNED: the new UI files the plan names for WP-9/10/12/14/15 — checked from the moment they
 *    exist, even before they import the book (a rule number typed by hand imports nothing).
 * 3. CHECKED: existing files those packages rewrite (hud.tsx, world-card.tsx, …). They are under the
 *    rule now; the digits they carried before the book are listed in ALLOW as a baseline that only
 *    shrinks — the package that touches the file moves them to the book or keeps them with a reason.
 * Exceptions that are not rules (an HTTP code, a product name with a digit) go to ALLOW with the
 * exact text, per file. An ALLOW text no longer found in its file fails the test (the list shrinks).
 *
 * What is checked:
 * - strictly (any digit): JSX text, UI attributes (title, aria-label, placeholder, alt, label …),
 *   string / template literals rendered directly in JSX (`{"…"}`, `{ok ? "…" : "…"}`), Pixi text
 *   (`text: "…"`, `.text = "…"`, `textContent` / `innerText`);
 * - every other string or template part in the file — consts, objects, toast() and other call
 *   arguments, custom component props — when it reads like UI text: a digit, a word and a space,
 *   and it is not a class list, a CSS value or a URL. Imports, literal types, class / style
 *   attributes and keys, cn() / clsx() / fetch() / console.* arguments, comparisons, `case` labels
 *   and element keys are ids, never UI text, and are skipped.
 * Time formatters and numbers read from the book are expressions, never literals, so they pass.
 * - hand-assembled rule labels: a template literal, a JSX element's own text or a string `+` that
 *   mixes words with a direct read of a rule constant imported from the book (`${SEASON_RULES.X}`,
 *   `{BASE.SEATS}`) — a label carrying a rule number is written by a builder of the rule module
 *   (HW §0: wipeWarnLabels, weekCountedLabel, membersLabel, …), the UI calls it. Files that print
 *   the book itself (PRINTS_BOOK: /season/rules) are exempt; other exceptions go to ALLOW_COMPOSED.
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
  "src/game/gates-system.ts", // WP-9: gate labels, channel ring
  "src/game/wipe-escape.ts", // WP-9: wipe arrow, warnings
  "src/game/event-pills.ts", // WP-9 stub, WP-10 fills: pump / quota / load pills
  "src/game/feed-ticker.ts", // WP-9 stub, WP-14 fills: feed and tile ticker
  "src/components/menu/panels/guild-donate-dialog.tsx", // WP-10
  "src/components/menu/panels/guild-base-tab.tsx", // WP-12
  "src/components/menu/chat-dock.tsx", // WP-14
  "src/components/menu/panels/guild-contribution-tab.tsx", // WP-15
  "src/components/menu/season-pass-dialog.tsx", // WP-15
  "src/app/season/rules/page.tsx", // WP-15
];

/** Existing files the hex-world packages rewrite (paths from apps/web; must exist). Append-only registry. */
export const CHECKED: readonly string[] = [
  "src/components/hud.tsx", // WP-9 (wipe warnings, gate cooldown), WP-10 / WP-14 mount points
  "src/components/menu/world-card.tsx", // WP-9
  "src/components/menu/play-controller.tsx", // WP-9 (Auto, server, entry limit)
  "src/components/menu/panels/guild-panel.tsx", // WP-12, WP-15, WP-14
  "src/components/menu/panels/leaderboards-panel.tsx", // WP-15
  "src/app/season/page.tsx", // WP-15
  "src/app/season/season-live.tsx", // WP-15
  "src/game/hud.ts", // WP-9, WP-10
  "src/game/world-events.ts", // WP-9, WP-10
  "src/game/fullmap.ts", // WP-9: the M overlay Tile / World tabs
  "src/game/intro.ts", // WP-9: the Crossing… / DEPLOYING card
  "src/game/renderer.ts", // WP-9
  "src/components/battle-screen.tsx", // WP-9
];

/**
 * Allowed literal texts per file (exact, whitespace collapsed). For CHECKED files: the baseline of
 * digits written before the rules book — the package that rewrites the file moves each one to the
 * book (or keeps it here with a reason). Not rules: model / product names, keyboard keys, versions.
 */
export const ALLOW: Readonly<Record<string, readonly string[]>> = {
  // Baseline 14.10 (before the book). WP-9: the roll cooldown from the movement rules; "G or 5" is a key binding.
  "src/components/hud.tsx": ["Space — dodge roll (5 s cooldown)", "Hand grenade: throw with G or 5 toward the cursor ("],
  // Baseline 14.10. WP-12 moves these to GUILD / BASE (hold, rejoin, invite TTL, tag hold).
  "src/components/menu/panels/guild-panel.tsx": [
    "The name and tag are held for you for 15 minutes while you pay.",
    "You can join another guild 12 hours after leaving",
    "invites last 24 h",
    "Everyone leaves; the tag is held for 7 days; the founding price is not refunded",
  ],
  // Baseline 14.10. WP-15 rebuilds the season pages from SEASON_RULES (LENGTH_DAYS, PRIZE.POOL_BPS, COSMETIC_PLACES, …).
  "src/app/season/page.tsx": [
    ". The top 3 guilds split a live SPOILS prize pool 50/30/20, and every eligible verified member of those guilds gets a gold, silver or bronze Founders NFT.",
  ],
  // After WP-1 (preseason): the day count comes from the season config, the knee text replaced the weekly cap, NFT texts say «eligible».
  "src/app/season/season-live.tsx": [
    "days. Guilds only. The top 3 split a prize pool that grows with every SPOILS spent in the game — and every eligible verified member of those guilds walks away with a Founders NFT.",
    "Season 1 — Founders",
    "Top 3 guilds split the pool",
    "Guilds, season passes, the store, market fees: 50% of every SPOILS spent in the game lands here.",
    "The more the server plays and spends, the bigger the pool the top 3 split on the last day.",
    "Top 3 take",
    "4 – 10",
    "Season cosmetics for the whole guild. Finish in the top 10 and it shows forever.",
    "Only guilds compete. Found one for $10 in SPOILS or join a crew that is already climbing.",
    "days the top 3 split the pool 50/30/20. Inside a guild it goes by personal contribution.",
    "+1 per",
    "Season 1 NFTs are never minted again.",
    "pass, get your guild in the top 3, and own the proof forever.",
  ],
  // Baseline 15.10: WP-11 took the season length to SEASON_RULES.LENGTH_DAYS (the v0 alias SEASON.S1_LENGTH_DAYS is gone),
  // which puts the home page teaser under the rule. WP-15 rebuilds the season pages from SEASON_RULES (as above).
  "src/components/season/season-landing.tsx": [
    "Season 1 · Founders is live",
    "Season 1",
    "Top 3 guilds",
    "days the top 3 guilds split the prize pool — and every eligible verified member of those guilds gets a Founders NFT that is never minted again.",
    "See Season 1",
    "Season 1 prizes",
    "Gold · silver · bronze NFT for every eligible verified member of the top 3 · places 4–10 get cosmetics",
  ],
  // Baseline 14.10: the airdrop / hot-zone multipliers of world-events.ts (not a hex rule yet). WP-10 takes them to the book.
  "src/game/world-events.ts": ["· loot refill · ×1.5 container XP", "· containers refilled · ×1.5 XP ·"],
  // Baseline 14.10: the Steppe map's cycle clock placeholders. WP-9 writes the tile's wipe with fmtCountdown.
  "src/game/fullmap.ts": ["CLOSES 00:00", "OPEN · CLOSES 00:00"],
};

/** UI files that print the rules book itself (GUILD_SEASON_RULES.md §6.6): composing text with book values is their job. */
export const PRINTS_BOOK: ReadonlySet<string> = new Set(["src/app/season/rules/page.tsx"]);

/** Allowed hand-assembled rule labels per file (exact text as composedRuleLabels reports it). Empty: none so far. */
export const ALLOW_COMPOSED: Readonly<Record<string, readonly string[]>> = {};

/** Rule modules of @extract/shared whose values a UI file may import. */
const RULE_MODULES = [
  "world-rules", "resource-events", "tile-loot", "season-rules", "guild-base", "chat", "rules-book",
  "map/hex/coords", "map/hex/layout", "map/hex/schedule", "map/hex/open-level", "map/hex/shape",
];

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

const scriptKind = (fileName: string): ts.ScriptKind => (fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** Value names a source imports from @extract/shared (type-only imports skipped). */
export function sharedValueImports(source: string, fileName = "x.tsx"): string[] {
  if (!source.includes("@extract/shared")) return [];
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind(fileName));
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

/** UI source files: .tsx anywhere under src/, .ts under src/game/ and src/components/; no tests. */
export function isUiFile(rel: string): boolean {
  if (/\.test\.tsx?$/.test(rel) || rel.endsWith(".d.ts")) return false;
  if (rel.endsWith(".tsx")) return rel.startsWith("src/");
  return rel.endsWith(".ts") && (rel.startsWith("src/game/") || rel.startsWith("src/components/"));
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && !e.name.startsWith(".")) out.push(...sourceFiles(p));
    } else if (/\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Every file under the rule now: automatic (a UI file importing a rule value), PLANNED that exist, CHECKED. */
export function filesUnderRule(): { files: string[]; auto: string[]; pendingPlanned: string[] } {
  const rules = ruleExportNames();
  const auto = sourceFiles(join(webRoot, "src"))
    .map((p) => relative(webRoot, p).split(sep).join("/"))
    .filter(isUiFile)
    .filter((rel) => sharedValueImports(readFileSync(join(webRoot, rel), "utf8"), rel).some((n) => n === "*" || rules.has(n)))
    .sort();
  const planned = PLANNED.filter((rel) => existsSync(join(webRoot, rel)));
  const pendingPlanned = PLANNED.filter((rel) => !planned.includes(rel));
  const files = [...new Set([...auto, ...planned, ...CHECKED])].sort();
  return { files, auto, pendingPlanned };
}

/** Attributes whose string value is shown to the player (checked strictly). */
const UI_ATTRS = new Set(["title", "aria-label", "aria-description", "aria-valuetext", "aria-roledescription", "placeholder", "alt", "label"]);
/** Attributes and object keys that hold ids, classes, styles, geometry or URLs — never UI text. */
const NON_TEXT_NAMES = new Set([
  "className", "class", "style", "css", "d", "viewBox", "points", "transform", "gradientTransform", "href", "src", "srcSet", "sizes",
  "key", "id", "htmlFor", "type", "name", "role", "rel", "target", "as", "media", "inputMode", "pattern", "autoComplete", "method",
  "fill", "stroke", "strokeWidth", "strokeDasharray", "strokeLinecap", "strokeLinejoin", "stopColor", "offset", "width", "height",
  "x", "y", "cx", "cy", "r", "rx", "ry", "x1", "x2", "y1", "y2", "fontFamily", "font", "color", "background", "backgroundImage",
  "boxShadow", "textShadow", "filter", "transition", "animation", "gridTemplateColumns", "gridTemplateRows", "gridArea", "inset",
  "margin", "padding", "border", "borderRadius", "cursor", "easing", "url", "path", "route", "query", "mime", "icon", "sound",
  "texture", "sprite", "asset", "event", "kind", "def", "testId",
]);
/** Calls whose string arguments are classes, selectors, URLs, storage keys or developer logs. */
const NON_TEXT_CALLS = new Set([
  "cn", "clsx", "classNames", "cx", "twMerge", "cva", "require", "fetch", "querySelector", "querySelectorAll", "getElementById",
  "addEventListener", "removeEventListener", "getItem", "setItem", "removeItem", "matchMedia", "getPropertyValue", "setProperty",
  "createElement", "log", "warn", "error", "debug", "info", "trace", "Symbol", "RegExp", "URL", "Error", "TypeError", "RangeError",
  "track", "metric", "beacon", "dispatchEvent", "CustomEvent", "Event",
]);

const COMPARE_OPS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
]);

function nameText(n: ts.Node | undefined): string | null {
  if (!n) return null;
  if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
  if (ts.isPropertyAccessExpression(n)) return n.name.text;
  return null;
}

/**
 * A Tailwind / CSS class list: every token starts with a letter or class punctuation (`!`, `-`, `[`,
 * `@`, `&`; `2xl:`), never with a digit, and nothing is upper case outside `[...]`. UI text with a
 * number always has a token that starts with one ("20+ min", "1% tax", "5 s").
 */
function classLike(t: string): boolean {
  return t.split(" ").every((tok) => /^(?:\d?xl:)?[!\-[@&a-z(]/.test(tok)) && !/[A-Z]/.test(t.replace(/\[[^\]]*\]/g, ""));
}
/** Words a CSS value may carry besides units, properties and functions. */
const CSS_WORDS = new Set([
  "solid", "dashed", "dotted", "ease", "linear", "infinite", "alternate", "forwards", "backwards", "both", "none", "auto", "inset",
  "transparent", "center", "top", "left", "right", "bottom", "repeat", "cover", "contain", "bold", "normal", "italic", "important",
  "currentcolor", "from", "deg", "turn", "steps", "end", "start", "and", "screen", "side",
]);
/** A CSS value or media query: lower case, units or colour / shape functions, almost no plain words ("1% tax on items" is text). */
function cssLike(t: string): boolean {
  if (/^(#[0-9a-f]{3,8}|rgba?\(|hsla?\()/i.test(t)) return true;
  if (t !== t.toLowerCase()) return false;
  if (!/(\d(px|rem|em|ms|s|deg|vh|vw|fr|%)(?![a-z])|(rgba?|hsla?|calc|var|cubic-bezier|inset|polygon|circle|ellipse|[a-z]+-gradient|(translate|scale|rotate)[xyz3d]*)\()/.test(t)) return false;
  const words = (t.match(/\b[a-z]{3,}\b(?![(\-:=])/g) ?? []).filter((w) => !CSS_WORDS.has(w));
  return words.length < 2;
}

/** Visible text of a literal: markup tags dropped ("<b>Wipe in 10 min</b>" → "Wipe in 10 min"), spaces collapsed. */
function visibleText(text: string): string {
  return text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

/** Reads like UI text: a digit, a word and a space, and not a class list, CSS value or URL. */
export function sentenceLike(text: string): boolean {
  const t = visibleText(text);
  if (!/\d/.test(t) || !/[A-Za-z]{2,}/.test(t) || !t.includes(" ")) return false;
  if (/^(https?:|\/|\.\.?\/|data:|#|mailto:)/.test(t)) return false;
  return !classLike(t) && !cssLike(t);
}

export interface DigitHit {
  line: number;
  text: string;
}

type Found = { node: ts.Node; text: string; strict: boolean };

/** Literal parts of an expression shown as is (string, template parts, both sides of ?: || ?? &&). */
function literalTexts(e: ts.Expression, out: Found[], strict: boolean): void {
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) out.push({ node: e, text: e.text, strict });
  else if (ts.isTemplateExpression(e)) {
    out.push({ node: e.head, text: e.head.text, strict });
    for (const s of e.templateSpans) out.push({ node: s.literal, text: s.literal.text, strict });
  } else if (ts.isConditionalExpression(e)) {
    literalTexts(e.whenTrue, out, strict);
    literalTexts(e.whenFalse, out, strict);
  } else if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.BarBarToken || e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)) {
    literalTexts(e.left, out, strict);
    literalTexts(e.right, out, strict);
  } else if (ts.isParenthesizedExpression(e)) literalTexts(e.expression, out, strict);
}

const isStringish = (n: ts.Node): boolean => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n);
const TEXT_PROPS = new Set(["text", "textContent", "innerText"]);

/** Hand-written digits in the UI strings of a .tsx / .ts source. */
export function uiDigitHits(source: string, fileName = "x.tsx", allow: readonly string[] = []): DigitHit[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  const found: Found[] = [];
  const strictNodes = new Set<ts.Node>();
  const strictly = (e: ts.Expression): void => {
    const before = found.length;
    literalTexts(e, found, true);
    for (const f of found.slice(before)) strictNodes.add(f.node);
  };
  const visit = (n: ts.Node): void => {
    // Ids, never UI text: module specifiers, literal types, `case` labels, element keys, tagged templates.
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isImportTypeNode(n) || ts.isLiteralTypeNode(n) || ts.isTaggedTemplateExpression(n)) return;
    if (ts.isCaseClause(n)) {
      n.statements.forEach(visit);
      return;
    }
    if (ts.isElementAccessExpression(n)) {
      visit(n.expression);
      if (!isStringish(n.argumentExpression)) visit(n.argumentExpression);
      return;
    }
    if (ts.isBinaryExpression(n) && COMPARE_OPS.has(n.operatorToken.kind)) {
      if (!isStringish(n.left)) visit(n.left);
      if (!isStringish(n.right)) visit(n.right);
      return;
    }
    if (ts.isJsxText(n)) {
      found.push({ node: n, text: n.text, strict: true });
      return;
    }
    if (ts.isJsxAttribute(n)) {
      const name = n.name.getText(sf);
      if (NON_TEXT_NAMES.has(name) || name.startsWith("data-")) return;
      if (UI_ATTRS.has(name) && n.initializer) {
        if (ts.isStringLiteral(n.initializer)) found.push({ node: n.initializer, text: n.initializer.text, strict: true });
        else if (ts.isJsxExpression(n.initializer) && n.initializer.expression) strictly(n.initializer.expression);
      }
    } else if (ts.isJsxExpression(n) && n.expression && (ts.isJsxElement(n.parent) || ts.isJsxFragment(n.parent))) {
      strictly(n.expression);
    } else if (ts.isPropertyAssignment(n)) {
      const key = nameText(n.name);
      if (key !== null && NON_TEXT_NAMES.has(key)) return;
      if (key !== null && TEXT_PROPS.has(key)) strictly(n.initializer);
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left)) {
      const key = n.left.name.text;
      if (NON_TEXT_NAMES.has(key)) return;
      if (TEXT_PROPS.has(key)) strictly(n.right);
    } else if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const callee = nameText(n.expression);
      const obj = ts.isPropertyAccessExpression(n.expression) ? nameText(n.expression.expression) : null;
      if ((callee !== null && NON_TEXT_CALLS.has(callee)) || obj === "console") {
        visit(n.expression);
        for (const a of n.arguments ?? []) if (!isStringish(a)) visit(a);
        return;
      }
    }
    if (!strictNodes.has(n)) {
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) found.push({ node: n, text: n.text, strict: false });
      else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) found.push({ node: n, text: n.text, strict: false });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const hits: DigitHit[] = [];
  const seen = new Set<ts.Node>();
  for (const f of found) {
    if (seen.has(f.node)) continue;
    seen.add(f.node);
    const text = visibleText(f.text);
    if (!/\d/.test(text) || allow.includes(text)) continue;
    if (f.strict ? cssLike(text) : !sentenceLike(text)) continue;
    hits.push({ line: sf.getLineAndCharacterOfPosition(f.node.getStart(sf)).line + 1, text });
  }
  return hits.sort((a, b) => a.line - b.line);
}

/** Local names of the rule constants (UPPER_SNAKE value exports of the rule modules) a source imports. */
function ruleConstLocals(sf: ts.SourceFile, ruleNames: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !st.moduleSpecifier.text.startsWith("@extract/shared")) continue;
    const clause = st.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const nb = clause.namedBindings;
    if (!nb || !ts.isNamedImports(nb)) continue;
    for (const el of nb.elements) {
      const name = (el.propertyName ?? el.name).text;
      if (!el.isTypeOnly && ruleNames.has(name) && /^[A-Z][A-Z0-9_]*$/.test(name)) out.add(el.name.text);
    }
  }
  return out;
}

/** Does an expression read one of `locals` directly (an identifier, not a property name)? */
function readsRuleConst(e: ts.Node, locals: ReadonlySet<string>): boolean {
  let hit = false;
  const walk = (n: ts.Node): void => {
    if (hit) return;
    if (ts.isIdentifier(n) && locals.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
      hit = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(e);
  return hit;
}

/** Literal text of a label: words a player reads (a word of 3+ letters that is not a CSS word, and a space). */
function labelText(text: string): boolean {
  const t = visibleText(text);
  if (!t.includes(" ") && !/^\s|\s$/.test(text)) return false;
  if (/^(https?:|\/|\.\.?\/|data:|#|mailto:)/.test(t) || (t !== "" && classLike(t))) return false;
  return (t.match(/[A-Za-z]{3,}/g) ?? []).some((w) => !CSS_WORDS.has(w.toLowerCase()));
}

/**
 * Hand-assembled rule labels of a source: a template literal, a JSX element's own text or a `+` of
 * strings that mixes label words with a direct read of a rule constant imported from the book.
 * Reported as the label with `\${…}` / `{…}` in place of the expressions.
 */
export function composedRuleLabels(source: string, fileName = "x.tsx", ruleNames: ReadonlySet<string> = ruleExportNames(), allow: readonly string[] = []): DigitHit[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  const locals = ruleConstLocals(sf, ruleNames);
  if (locals.size === 0) return [];
  const hits: DigitHit[] = [];
  const at = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const push = (n: ts.Node, text: string): void => {
    const t = text.replace(/\s+/g, " ").trim();
    if (!allow.includes(t)) hits.push({ line: at(n), text: t });
  };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isTaggedTemplateExpression(n)) return;
    if (ts.isJsxAttribute(n)) {
      const name = n.name.getText(sf);
      if (NON_TEXT_NAMES.has(name) || name.startsWith("data-")) return;
    }
    if (ts.isPropertyAssignment(n)) {
      const key = nameText(n.name);
      if (key !== null && NON_TEXT_NAMES.has(key)) return;
    }
    if (ts.isCallExpression(n)) {
      const callee = nameText(n.expression);
      const obj = ts.isPropertyAccessExpression(n.expression) ? nameText(n.expression.expression) : null;
      if ((callee !== null && NON_TEXT_CALLS.has(callee)) || obj === "console") return;
    }
    if (ts.isTemplateExpression(n)) {
      const lits = [n.head.text, ...n.templateSpans.map((x) => x.literal.text)];
      if (labelText(lits.join(" ")) && n.templateSpans.some((x) => readsRuleConst(x.expression, locals))) {
        push(n, n.head.text + n.templateSpans.map((x) => "${…}" + x.literal.text).join(""));
      }
    } else if ((ts.isJsxElement(n) || ts.isJsxFragment(n)) && n.children.some((c) => ts.isJsxExpression(c) && c.expression && readsRuleConst(c.expression, locals))) {
      const own = n.children.filter((c) => ts.isJsxText(c) || ts.isJsxExpression(c));
      const text = own.map((c) => (ts.isJsxText(c) ? c.text : "{…}")).join("");
      if (labelText(own.filter(ts.isJsxText).map((c) => c.text).join(" "))) push(n, text);
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken && !ts.isBinaryExpression(n.parent)) {
      const parts: ts.Expression[] = [];
      const flat = (e: ts.Expression): void => {
        if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
          flat(e.left);
          flat(e.right);
        } else parts.push(e);
      };
      flat(n);
      const strs = parts.filter((e): e is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral => ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e));
      if (strs.length > 0 && labelText(strs.map((e) => e.text).join(" ")) && parts.some((e) => !strs.includes(e as never) && readsRuleConst(e, locals))) {
        push(n, parts.map((e) => (strs.includes(e as never) ? (e as ts.StringLiteral).text : "${…}")).join(""));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits.sort((a, b) => a.line - b.line);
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

test("ui numbers: strings in consts, objects, toasts, props and Pixi text are checked; ids, classes and CSS are not", () => {
  const src = `
    import { thing } from "./v2/thing-3";
    const HINT = "T2+ tiles have no free extract";
    const LABELS = { warn: "Wipe in 5 min — reach a gate", key: "wipe_10", className: "w-10 grid-cols-2" };
    function f(kind: "warn10" | "warn5", t: Text, el: HTMLElement) {
      toast("Free-kit entries: next in 12:30");
      t.text = "Pump 142/300";
      el.textContent = \`Load \${n}/60\`;
      const s = new Text({ text: "x2", style: { fontFamily: "Inter 700" } });
      if (kind === "warn10") return cn("mt-2 px-3", ok && "text-[13px] md:w-1/2");
      switch (kind) { case "warn5": break; }
      console.log("tick 30 hz", 5);
      localStorage.setItem("extract:v2 hud 3", "1");
      const css = "0 0 8px rgba(0, 0, 0, 0.5)";
      const url = "/api/world/hex?v=2 x";
      return map["slot 3"] + "20+ min left";
    }
    const el = <Panel hint="Bring 300 CR" sub={ok ? "Top 3 guilds" : null} className="gap-2" style={{ width: "calc(100% - 8px)" }} />;`;
  const hits = uiDigitHits(src, "x.tsx").map((h) => h.text);
  assert.deepEqual(hits, [
    "T2+ tiles have no free extract",
    "Wipe in 5 min — reach a gate",
    "Free-kit entries: next in 12:30",
    "Pump 142/300",
    "/60",
    "x2",
    "20+ min left",
    "Bring 300 CR",
    "Top 3 guilds",
  ]);
  assert.ok(sentenceLike("Wipe in 10 min") && sentenceLike("1% tax on items entering the pool") && sentenceLike("5 s cooldown"));
  assert.ok(!sentenceLike("w-10 p-4 flex") && !sentenceLike("translate(10px, 0)") && !sentenceLike("inset(0 0 100% 0)") && !sentenceLike("wipe_10"));
  assert.ok(!sentenceLike("!h-[60%] -rotate-12 [filter:drop-shadow(0_6px_0_#000)]") && !sentenceLike("2xl:w-1/2 md:[@media(max-height:500px)]:!m-0"));
  assert.ok(!sentenceLike("(max-height: 500px)") && !sentenceLike('<span style="width:9px">') && sentenceLike("<b>Wipe in 10 min</b>"));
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
  assert.deepEqual(sharedValueImports(src, "x.ts"), ["GATE", "WORLD"]);
  assert.deepEqual(sharedValueImports(`import * as S from "@extract/shared";`), ["*"]);
  assert.ok(isUiFile("src/game/feed-ticker.ts") && isUiFile("src/components/menu/x.tsx") && isUiFile("src/app/season/page.tsx"));
  assert.ok(!isUiFile("src/lib/season/points.ts") && !isUiFile("src/game/hud.test.ts") && !isUiFile("src/components/x.test.tsx"));
});

test("ui numbers: a label assembled in the UI from book constants is flagged; builders, ids and CSS are not", () => {
  const names = new Set(["SEASON_RULES", "BASE", "TILE", "weekCountedLabel", "fmtThousands"]);
  const src = `
    import { SEASON_RULES, BASE as B, TILE, weekCountedLabel, fmtThousands } from "@extract/shared";
    import { GUILD } from "@extract/shared";
    const a = \`Season (best \${SEASON_RULES.BEST_WEEKS} of \${SEASON_RULES.WEEKS})\`;
    const b = <p>Members {n}/{B.SEATS} · verified {v}</p>;
    const c = "Weekly account limit " + fmtThousands(x) + "/" + fmtThousands(SEASON_RULES.ACCOUNT_WEEK_MAX);
    const ok1 = weekCountedLabel(c1, r1);
    const ok2 = \`\${TILE.SIZE}px\`;
    const ok3 = <div style={{ width: \`\${TILE.SIZE}px solid\` }} className={\`w-\${B.SEATS}\`} />;
    const ok4 = \`Guild of \${GUILD.MAX_MEMBERS}\`;
    const ok5 = <p>{fmtThousands(SEASON_RULES.KNEE_K)}</p>;
    const ok6 = \`\${CHAT_KEY}:\${SEASON_RULES.WEEKS}\`;
    const ok7 = <p>Wipe in {left}</p>;
  `;
  assert.deepEqual(composedRuleLabels(src, "x.tsx", names).map((h) => h.text), [
    "Season (best ${…} of ${…})",
    "Members {…}/{…} · verified {…}",
    "Weekly account limit ${…}/${…}",
  ]);
  assert.deepEqual(composedRuleLabels(src, "x.tsx", names, ["Season (best ${…} of ${…})"]).length, 2);
  assert.deepEqual(composedRuleLabels(`const a = \`Best \${SEASON_RULES.BEST_WEEKS}\`;`, "x.ts", names), [], "no import, no rule constant");
});

test("ui numbers: UI files under the rule carry no hand-written rule numbers", (t) => {
  for (const rel of CHECKED) assert.ok(existsSync(join(webRoot, rel)), `${rel}: registered in ui-numbers.test.ts but missing`);
  const { files, pendingPlanned } = filesUnderRule();
  for (const rel of Object.keys(ALLOW)) assert.ok(files.includes(rel) || PLANNED.includes(rel), `ALLOW entry for a file not under the rule: ${rel}`);
  if (pendingPlanned.length > 0) t.diagnostic(`planned, not created yet: ${pendingPlanned.join(", ")}`);
  t.diagnostic(`files under the rule: ${files.length}`);
  for (const rel of files) {
    const source = readFileSync(join(webRoot, rel), "utf8");
    const allow = ALLOW[rel] ?? [];
    const hits = uiDigitHits(source, rel, allow);
    assert.deepEqual(hits, [], `${rel}: numbers must come from the rules book (@extract/shared) or go to ALLOW`);
    // The baseline only shrinks: an allowed text that is gone from the file must leave ALLOW.
    const present = new Set(uiDigitHits(source, rel).map((h) => h.text));
    const stale = allow.filter((a) => !present.has(a));
    assert.deepEqual(stale, [], `${rel}: ALLOW texts no longer in the file — remove them`);
  }
});

test("ui numbers: UI files under the rule do not assemble rule labels from book constants", () => {
  const { files } = filesUnderRule();
  const names = ruleExportNames();
  for (const rel of Object.keys(ALLOW_COMPOSED)) assert.ok(files.includes(rel), `ALLOW_COMPOSED entry for a file not under the rule: ${rel}`);
  for (const rel of files) {
    if (PRINTS_BOOK.has(rel)) continue;
    const source = readFileSync(join(webRoot, rel), "utf8");
    const allow = ALLOW_COMPOSED[rel] ?? [];
    assert.deepEqual(composedRuleLabels(source, rel, names, allow), [], `${rel}: a label with a rule number is built by the rule module (a label builder), not in the UI`);
    const present = new Set(composedRuleLabels(source, rel, names).map((h) => h.text));
    assert.deepEqual(allow.filter((a) => !present.has(a)), [], `${rel}: ALLOW_COMPOSED texts no longer in the file — remove them`);
  }
});
