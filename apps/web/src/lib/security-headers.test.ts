/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/security-headers.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { apkDownloadHeaders, securityHeaders } from "./security-headers.mjs";

const byKey = (env: Record<string, string | undefined>) =>
  Object.fromEntries(securityHeaders(env).flatMap((r) => r.headers.map((h) => [h.key, h.value])));

describe("securityHeaders (security audit)", () => {
  it("nosniff, referrer policy; HSTS in production builds; no build-time CSP (middleware sets frame-ancestors)", () => {
    const dev = byKey({ NODE_ENV: "development" });
    assert.equal(dev["X-Content-Type-Options"], "nosniff");
    assert.equal(dev["Referrer-Policy"], "strict-origin-when-cross-origin");
    assert.equal(dev["Content-Security-Policy"], undefined, "runtime, per request: middleware.ts");
    assert.equal(dev["Strict-Transport-Security"], undefined, "never pins localhost to https");
    assert.equal(byKey({ NODE_ENV: "production" })["Strict-Transport-Security"], "max-age=31536000");
    assert.equal(dev["X-Frame-Options"], undefined);
    assert.equal(securityHeaders({ IDOS_TITLE_IDS: "8YECHSD4" }).length, 1);
  });

  it("/spoils.apk downloads as an Android package", () => {
    const [rule] = apkDownloadHeaders();
    const h = Object.fromEntries(rule!.headers.map((x) => [x.key, x.value]));
    assert.equal(rule!.source, "/spoils.apk");
    assert.equal(h["Content-Type"], "application/vnd.android.package-archive");
    assert.match(h["Content-Disposition"]!, /^attachment/);
  });
});
