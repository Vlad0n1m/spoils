/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/edition.test.ts
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_IDOS_FRAME_ANCESTORS,
  MAIN_SITE_URL,
  SPOILS_TRADE_URL,
  framedByIdos,
  frameAncestorSources,
  frameAncestorsDirective,
  idosApiEnabled,
  idosShellOrigins,
  inIdosClient,
  isFramed,
  isIdosAccountEmail,
  isIdosApiPath,
  isIdosHostOrigin,
  parseFrameAncestors,
  parseIdosTitleIds,
  serverShellOrigins,
  titleShellOrigin,
  wildcardSources,
} from "./edition";
import { BRAND } from "./brand";

describe("one product", () => {
  it("has no edition name", () => {
    assert.equal(BRAND.name, "SPOILS");
    assert.equal((BRAND as Record<string, unknown>).edition, undefined);
  });

  it("points wallet and trade links at the real sites", () => {
    assert.equal(MAIN_SITE_URL, "https://spoils.gg");
    assert.equal(SPOILS_TRADE_URL, "https://idosgames.com/app/8YECHSD4/");
  });
});

describe("parseFrameAncestors", () => {
  it("falls back to the iDos defaults when unset or empty", () => {
    for (const raw of [undefined, null, "", "  ", " , "]) {
      const r = parseFrameAncestors(raw);
      assert.deepEqual(r.sources, [...DEFAULT_IDOS_FRAME_ANCESTORS]);
      assert.equal(r.usedDefault, true);
      assert.deepEqual(r.rejected, []);
    }
    assert.deepEqual(DEFAULT_IDOS_FRAME_ANCESTORS, ["https://idosgames.com", "https://www.idosgames.com"]);
  });

  it("never trusts every iDos-hosted title by default; a wildcard is an explicit opt-in", () => {
    // Other publishers' titles live at {titleid}.idos.games too: a wildcard default would let any of
    // them frame the signed-in edition.
    assert.deepEqual(wildcardSources(DEFAULT_IDOS_FRAME_ANCESTORS), []);
    assert.ok(!DEFAULT_IDOS_FRAME_ANCESTORS.some((s) => s.includes("idos.games")));
    const exact = parseFrameAncestors("https://idosgames.com https://www.idosgames.com https://spoils.idos.games");
    assert.deepEqual(wildcardSources(exact.sources), []);
    assert.deepEqual(wildcardSources(parseFrameAncestors("https://idosgames.com https://*.idos.games").sources), ["https://*.idos.games"]);
  });

  it("accepts https origins and wildcard subdomains, split by spaces or commas", () => {
    const r = parseFrameAncestors("https://idosgames.com, https://*.idos.games  https://dev.example.org:8443/");
    assert.deepEqual(r.sources, ["https://idosgames.com", "https://*.idos.games", "https://dev.example.org:8443"]);
    assert.equal(r.usedDefault, false);
    assert.deepEqual(r.rejected, []);
  });

  it("lowercases and removes duplicates", () => {
    assert.deepEqual(parseFrameAncestors("https://IDOSGAMES.com https://idosgames.com/").sources, ["https://idosgames.com"]);
  });

  it("allows plain http only for localhost test pages", () => {
    assert.deepEqual(parseFrameAncestors("http://localhost:5173 http://127.0.0.1").sources, ["http://localhost:5173", "http://127.0.0.1"]);
    const r = parseFrameAncestors("http://idosgames.com");
    assert.deepEqual(r.rejected, ["http://idosgames.com"]);
    assert.equal(r.usedDefault, true);
  });

  it("drops anything that would open the site to every framer or inject a directive", () => {
    const bad = ["*", "https:", "https://*", "'none'", "'self'", "data:", "https://idosgames.com/play", "https://idosgames.com;", "https://*.*.idos.games", "idosgames.com", "https://a.com;script-src"];
    const r = parseFrameAncestors([...bad, "https://ok.example.com"].join(" "));
    assert.deepEqual(r.sources, ["https://ok.example.com"]);
    assert.deepEqual(r.rejected, bad);
  });

  it("uses the defaults when every token is invalid", () => {
    const r = parseFrameAncestors("* https:");
    assert.deepEqual(r.sources, [...DEFAULT_IDOS_FRAME_ANCESTORS]);
    assert.equal(r.usedDefault, true);
    assert.deepEqual(r.rejected, ["*", "https:"]);
  });
});


describe("frame-ancestors (runtime env)", () => {
  it("defaults to idosgames.com plus the exact shells of IDOS_TITLE_IDS", () => {
    assert.deepEqual(frameAncestorSources({}), ["https://idosgames.com", "https://www.idosgames.com"]);
    assert.equal(
      frameAncestorsDirective(frameAncestorSources({ IDOS_TITLE_IDS: "ABCD1234-DEV" })),
      "frame-ancestors 'self' https://idosgames.com https://www.idosgames.com https://abcd1234-dev.idos.games",
    );
  });

  it("an explicit IDOS_FRAME_ANCESTORS list wins", () => {
    assert.deepEqual(frameAncestorSources({ IDOS_TITLE_IDS: "ABCD1234", IDOS_FRAME_ANCESTORS: "https://idosgames.com" }), ["https://idosgames.com"]);
    assert.equal(frameAncestorsDirective([]), "frame-ancestors 'self'");
  });
});

describe("isFramed / iDos client context", () => {
  const top = {};
  it("compares window.top with window.self", () => {
    assert.equal(isFramed({ self: top, top }), false);
    assert.equal(isFramed({ self: {}, top }), true);
  });

  it("counts a throwing window.top as framed", () => {
    const win = {
      self: {},
      get top(): unknown {
        throw new Error("SecurityError");
      },
    };
    assert.equal(isFramed(win), true);
  });

  it("is false without a window (server render)", () => {
    assert.equal(isFramed(), false);
    assert.equal(framedByIdos(), false);
  });

  it("recognises iDos hosts only", () => {
    for (const o of ["https://idosgames.com", "https://www.idosgames.com", "https://8yechsd4.idos.games", "https://8yechsd4-dev.idos.games"]) {
      assert.equal(isIdosHostOrigin(o), true, o);
    }
    for (const o of [null, "", "http://idosgames.com", "https://idosgames.com.evil.example", "https://evil.example", "https://x.idos.games", "not a url"]) {
      assert.equal(isIdosHostOrigin(o), false, String(o));
    }
  });

  it("framed by an iDos page (ancestorOrigins, else the referrer); not by anyone else", () => {
    const anc = (o: string) => ({ length: 1, 0: o });
    assert.equal(framedByIdos({ self: {}, top, location: { ancestorOrigins: anc("https://idosgames.com") } }), true);
    assert.equal(framedByIdos({ self: {}, top, location: { ancestorOrigins: anc("https://evil.example") } }), false);
    assert.equal(framedByIdos({ self: {}, top, document: { referrer: "https://8yechsd4.idos.games/x" } }), true);
    assert.equal(framedByIdos({ self: {}, top, document: { referrer: "" } }), false);
    assert.equal(framedByIdos({ self: top, top, location: { ancestorOrigins: anc("https://idosgames.com") } }), false, "not framed");
  });

  it("the shell bundle is the iDos client; spoils.gg is not", () => {
    assert.equal(inIdosClient("idos", { self: top, top }), true);
    assert.equal(inIdosClient("", { self: top, top }), false);
    assert.equal(inIdosClient("", { self: {}, top, document: { referrer: "https://idosgames.com/app/8YECHSD4/" } }), true);
  });
});

describe("iDos Titles and shells", () => {
  it("parses IDOS_TITLE_IDS", () => {
    assert.deepEqual(parseIdosTitleIds("abcd1234, ABCD1234-dev  junk *.idos.games ABCD1234"), ["ABCD1234", "ABCD1234-DEV"]);
    assert.deepEqual(parseIdosTitleIds(undefined), []);
    assert.deepEqual(parseIdosTitleIds("ABC"), []);
  });

  it("maps a Title to its shell origin", () => {
    assert.equal(titleShellOrigin("ABCD1234"), "https://abcd1234.idos.games");
    assert.equal(titleShellOrigin("ABCD1234-DEV"), "https://abcd1234-dev.idos.games");
    assert.deepEqual(idosShellOrigins({ IDOS_TITLE_IDS: "ABCD1234 ABCD1234-DEV" }), [
      "https://abcd1234.idos.games",
      "https://abcd1234-dev.idos.games",
    ]);
    assert.deepEqual(serverShellOrigins({ IDOS_TITLE_IDS: "ABCD1234" }), ["https://abcd1234.idos.games"]);
    assert.deepEqual(serverShellOrigins({}), []);
  });

  it("turns /api/idos on only with IDOS_TITLE_IDS", () => {
    assert.equal(idosApiEnabled({}), false);
    assert.equal(idosApiEnabled({ IDOS_TITLE_IDS: "junk" }), false);
    assert.equal(idosApiEnabled({ IDOS_TITLE_IDS: "8YECHSD4" }), true);
    for (const p of ["/api/idos", "/api/idos/", "/api/idos/session", "/API/IDOS/shop/buy"]) assert.equal(isIdosApiPath(p), true, p);
    for (const p of ["/api/idosx", "/api/market", "/idos"]) assert.equal(isIdosApiPath(p), false, p);
  });

  it("recognises iDos-made accounts by their placeholder email", () => {
    assert.equal(isIdosAccountEmail("0123abcd@idos.invalid"), true);
    assert.equal(isIdosAccountEmail("player@example.com"), false);
    assert.equal(isIdosAccountEmail(undefined), false);
  });
});
