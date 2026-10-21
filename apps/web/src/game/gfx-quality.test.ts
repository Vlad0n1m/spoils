/**
 * Graphics quality (gfx-quality.ts): software-renderer detection, Auto's resolution, the slow-frame watch and the store.
 *
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/gfx-quality.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  COSMETIC_SYSTEMS,
  FrameWatch,
  FRAME_WATCH,
  GFX,
  GFX_AUTO_KEY,
  GFX_NOTICE_KEY,
  GFX_SOFT_KEY,
  GFX_STORAGE_KEY,
  closeSoftwareNotice,
  frameWatchWanted,
  getGfxPref,
  gfxLevel,
  isSoftwareRenderer,
  loadGfxPref,
  noteRenderer,
  noteSlowFrames,
  resetGfxStore,
  resolveGfx,
  resolutionOf,
  SOFTWARE_RESOLUTION,
  setGfxPref,
  softwareRendering,
  type GfxKV,
} from "./gfx-quality";

function kv(init: Record<string, string> = {}): GfxKV & { data: Record<string, string> } {
  const data = { ...init };
  return {
    data,
    getItem: (k) => (k in data ? data[k]! : null),
    setItem: (k, v) => {
      data[k] = v;
    },
    removeItem: (k) => {
      delete data[k];
    },
  };
}

/** Feeds `seconds` of frames of `ms` each (from `t0`); returns the time and whether the watch fired. */
function feed(w: FrameWatch, ms: number, seconds: number, t0: number): { t: number; fired: boolean } {
  let t = t0;
  let fired = false;
  const end = t0 + seconds * 1000;
  while (t < end) {
    t += ms;
    if (w.push(ms, t)) fired = true;
  }
  return { t, fired };
}

describe("isSoftwareRenderer", () => {
  it("knows the software rasterizers", () => {
    for (const r of [
      "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)",
      "Google SwiftShader",
      "ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "llvmpipe (LLVM 15.0.7, 256 bits)",
      "softpipe",
      "Apple Software Renderer",
    ]) {
      assert.equal(isSoftwareRenderer(r), true, r);
    }
  });

  it("leaves real GPUs alone, old Intel ones too", () => {
    for (const r of [
      "ANGLE (Intel, Intel(R) G41 Express Chipset (Microsoft Corporation - WDDM 1.1) Direct3D9Ex vs_3_0 ps_3_0, igdumd32.dll)",
      "ANGLE (Intel, Mobile Intel(R) 4 Series Express Chipset Family Direct3D11 vs_4_0 ps_4_0, D3D11)",
      "ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)",
      "Adreno (TM) 740",
      "Mali-G57",
      "WebKit WebGL",
      "",
    ]) {
      assert.equal(isSoftwareRenderer(r), false, r);
    }
  });
});

describe("resolveGfx", () => {
  it("an explicit choice wins over everything", () => {
    assert.equal(resolveGfx("high", true, true), "high");
    assert.equal(resolveGfx("low", false, false), "low");
  });

  it("Auto is High until a step-down or a software renderer", () => {
    assert.equal(resolveGfx("auto", false, false), "high");
    assert.equal(resolveGfx("auto", true, false), "low");
    assert.equal(resolveGfx("auto", false, true), "low");
  });

  it("Low is cheaper on every axis and keeps the gameplay layers", () => {
    assert.equal(GFX.low.resolutionCap, 1);
    assert.equal(GFX.low.antialias, false);
    assert.ok(GFX.low.fogRes < GFX.high.fogRes);
    assert.equal(GFX.low.cosmetics, false);
    // Only decoration is dropped: never the weather (it can hide players), the fog or the indicators.
    assert.deepEqual([...COSMETIC_SYSTEMS].sort(), ["ambient", "wildlife"]);
  });

  it("resolution: 1.5 cap on High, 1 on Low, 3/4 on Low without a GPU, never above the screen's", () => {
    assert.equal(resolutionOf("high", false, 2), 1.5);
    assert.equal(resolutionOf("high", false, 1), 1);
    assert.equal(resolutionOf("low", false, 2), 1);
    assert.equal(resolutionOf("low", true, 1), SOFTWARE_RESOLUTION);
    assert.equal(resolutionOf("high", true, 1), 1, "an explicit High keeps full resolution");
    assert.equal(resolutionOf("low", true, 0.5), 0.5);
    assert.equal(resolutionOf("low", false, 0), 1);
  });

  it("reads the stored pref, anything else is auto", () => {
    assert.equal(loadGfxPref(kv({ [GFX_STORAGE_KEY]: "low" })), "low");
    assert.equal(loadGfxPref(kv({ [GFX_STORAGE_KEY]: "ultra" })), "auto");
    assert.equal(loadGfxPref(null), "auto");
    const broken: GfxKV = { getItem: () => { throw new Error("blocked"); }, setItem: () => {}, removeItem: () => {} };
    assert.equal(loadGfxPref(broken), "auto");
  });
});

describe("FrameWatch", () => {
  it("fires after ~10 s of p95 above 25 ms, once", () => {
    const w = new FrameWatch();
    const warm = feed(w, 16.7, FRAME_WATCH.WARMUP_MS / 1000, 0);
    assert.equal(warm.fired, false);
    const slow9 = feed(w, 40, 9, warm.t);
    assert.equal(slow9.fired, false);
    const slow = feed(w, 40, 2.5, slow9.t);
    assert.equal(slow.fired, true);
    assert.equal(feed(w, 40, 20, slow.t).fired, false, "fires once");
  });

  it("a smooth game never fires, even with the odd hitch", () => {
    const w = new FrameWatch();
    let t = 0;
    let fired = false;
    for (let i = 0; i < 60 * 120; i++) {
      const ms = i % 30 === 0 ? 60 : 16.7; // one long frame every half second: p95 stays at 16.7
      t += ms;
      if (w.push(ms, t)) fired = true;
    }
    assert.equal(fired, false);
  });

  it("a good second breaks the run", () => {
    const w = new FrameWatch();
    let { t } = feed(w, 16.7, 6, 0);
    ({ t } = feed(w, 40, 8, t));
    ({ t } = feed(w, 16.7, 1.5, t));
    assert.equal(w.slowRunMs, 0);
    assert.equal(feed(w, 40, 8, t).fired, false);
  });

  it("slow frames during the warm-up do not count", () => {
    const w = new FrameWatch();
    const r = feed(w, 50, FRAME_WATCH.WARMUP_MS / 1000 + 4, 0);
    assert.equal(r.fired, false);
    assert.ok(w.slowRunMs < FRAME_WATCH.HOLD_MS);
  });

  it("a hidden tab (a gap of seconds) restarts the run", () => {
    const w = new FrameWatch();
    let { t } = feed(w, 16.7, 6, 0);
    ({ t } = feed(w, 40, 8, t));
    t += 5000;
    assert.equal(w.push(5000, t), false);
    assert.equal(w.slowRunMs, 0);
    assert.equal(feed(w, 40, 8, t).fired, false);
  });
});

describe("the store", () => {
  afterEach(() => resetGfxStore());

  it("a software renderer turns Auto Low, remembers it and asks for the notice", () => {
    const s = kv();
    resetGfxStore(s);
    assert.equal(gfxLevel(), "high");
    assert.equal(noteRenderer("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)"), true);
    assert.equal(gfxLevel(), "low");
    assert.equal(s.data[GFX_SOFT_KEY], "1");
    assert.equal(frameWatchWanted(), false);
    // The next page load starts Low from app.init.
    resetGfxStore(s);
    assert.equal(softwareRendering(), true);
    assert.equal(gfxLevel(), "low");
  });

  it("a hardware renderer later clears the flag and the closed notice", () => {
    const s = kv({ [GFX_SOFT_KEY]: "1" });
    resetGfxStore(s);
    closeSoftwareNotice();
    assert.equal(s.data[GFX_NOTICE_KEY], "1");
    assert.equal(noteRenderer("ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)"), false);
    assert.equal(softwareRendering(), false);
    assert.equal(gfxLevel(), "high");
    assert.equal(s.data[GFX_SOFT_KEY], undefined);
    assert.equal(s.data[GFX_NOTICE_KEY], undefined);
  });

  it("an unreadable renderer (\"\") changes nothing", () => {
    const s = kv({ [GFX_SOFT_KEY]: "1" });
    resetGfxStore(s);
    assert.equal(noteRenderer(""), false);
    assert.equal(softwareRendering(), true);
  });

  it("an explicit High stays High on a software renderer", () => {
    const s = kv({ [GFX_STORAGE_KEY]: "high" });
    resetGfxStore(s);
    noteRenderer("Google SwiftShader");
    assert.equal(gfxLevel(), "high");
    assert.equal(softwareRendering(), true, "the notice still explains it");
  });

  it("slow frames step Auto down for good; not an explicit High", () => {
    const s = kv();
    resetGfxStore(s);
    assert.equal(frameWatchWanted(), true);
    noteSlowFrames(1000);
    assert.equal(gfxLevel(), "low");
    assert.equal(s.data[GFX_AUTO_KEY], "low");
    assert.equal(frameWatchWanted(), false);
    resetGfxStore(s);
    assert.equal(gfxLevel(), "low", "remembered");

    const h = kv({ [GFX_STORAGE_KEY]: "high" });
    resetGfxStore(h);
    assert.equal(frameWatchWanted(), false);
    noteSlowFrames();
    assert.equal(gfxLevel(), "high");
    assert.equal(h.data[GFX_AUTO_KEY], undefined);
  });

  it("the choice persists; Auto removes the key", () => {
    const s = kv();
    resetGfxStore(s);
    setGfxPref("low");
    assert.equal(s.data[GFX_STORAGE_KEY], "low");
    assert.equal(getGfxPref(), "low");
    setGfxPref("auto");
    assert.equal(s.data[GFX_STORAGE_KEY], undefined);
    assert.equal(getGfxPref(), "auto");
  });
});
