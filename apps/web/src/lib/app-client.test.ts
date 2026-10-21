/**
 * detectAppClient (lib/app-client.ts): which sign-in the sheet leads with.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/app-client.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { detectAppClient } from "./app-client";

const SEEKER_WEBSHELL =
  "Mozilla/5.0 (Linux; Android 15; Seeker Build/AP3A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36 Solana Mobile Web Shell";
const PIXEL_WEBSHELL = "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36 Solana Mobile Web Shell";
const ANDROID_CHROME = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36";
const DESKTOP = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

describe("detectAppClient", () => {
  it("the Seeker: webshell user agent with the model, the hint cookie, or the Chrome model", () => {
    assert.equal(detectAppClient({ userAgent: SEEKER_WEBSHELL }), "seeker");
    assert.equal(detectAppClient({ userAgent: ANDROID_CHROME, hint: "seeker" }), "seeker");
    assert.equal(detectAppClient({ userAgent: ANDROID_CHROME, installed: true, model: "Seeker" }), "seeker");
  });
  it("the Android app on another phone: webshell, TWA (installed display mode) or the apk hint", () => {
    assert.equal(detectAppClient({ userAgent: PIXEL_WEBSHELL }), "android-app");
    assert.equal(detectAppClient({ userAgent: ANDROID_CHROME, installed: true }), "android-app");
    assert.equal(detectAppClient({ userAgent: ANDROID_CHROME, hint: "apk" }), "android-app");
  });
  it("the browser: Android Chrome tab and desktop (a stale hint never makes a desktop an app)", () => {
    assert.equal(detectAppClient({ userAgent: ANDROID_CHROME, hint: "web" }), "web");
    assert.equal(detectAppClient({ userAgent: DESKTOP, hint: "apk" }), "web");
    assert.equal(detectAppClient({ userAgent: DESKTOP, hint: "seeker", installed: true }), "web");
  });
});
