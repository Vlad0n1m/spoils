// run-util.mjs (helpers of run-browser.mjs): result files are never overwritten, the newest run is read,
// a half-written device result does not end a run, and --duty never stops a pid a page made up.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { byRun, deviceResults, hostLine, isWebContent, processCommand, uniqueStamp } from "./run-util.mjs";

const tmp = mkdtempSync(join(os.tmpdir(), "bench-run-util-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

test("uniqueStamp: a second run in the same minute gets -r2, -r3; other configurations do not collide", () => {
  const dir = join(tmp, "stamps");
  assert.equal(uniqueStamp(dir, "2026-10-14-20-16-metal"), "2026-10-14-20-16-metal"); // no dir yet
  mkdirSync(dir);
  writeFileSync(join(dir, "tile-2026-10-14-20-16-metal.json"), "{}");
  writeFileSync(join(dir, "tile-2026-10-14-20-16-metal-duty.json"), "{}");
  assert.equal(uniqueStamp(dir, "2026-10-14-20-16-metal"), "2026-10-14-20-16-metal-r2");
  writeFileSync(join(dir, "partial-hop-2026-10-14-20-16-metal-r2.json"), "{}");
  assert.equal(uniqueStamp(dir, "2026-10-14-20-16-metal"), "2026-10-14-20-16-metal-r3");
  assert.equal(uniqueStamp(dir, "2026-10-14-20-16-metal-duty"), "2026-10-14-20-16-metal-duty-r2");
  assert.equal(uniqueStamp(dir, "2026-10-14-20-16-swiftshader"), "2026-10-14-20-16-swiftshader");
  writeFileSync(join(dir, "webkit-2026-10-14-20-22.json"), "{}");
  assert.equal(uniqueStamp(dir, "2026-10-14-20-22"), "2026-10-14-20-22-r2");
});

test("byRun: a repeat of a stamp sorts after it (report.mjs picks the newest run)", () => {
  const names = ["tile-2026-10-14-20-16-metal-r2.json", "tile-2026-10-14-20-16-metal-r10.json", "tile-2026-10-14-20-16-metal.json", "tile-2026-10-14-16-03-metal.json", "tile-2026-10-14-20-16-metal-duty.json"];
  assert.deepEqual([...names].sort(byRun), [
    "tile-2026-10-14-16-03-metal.json",
    "tile-2026-10-14-20-16-metal-duty.json",
    "tile-2026-10-14-20-16-metal.json",
    "tile-2026-10-14-20-16-metal-r2.json",
    "tile-2026-10-14-20-16-metal-r10.json",
  ]);
  // A minute that ends the name is not a repeat number.
  assert.deepEqual(["webkit-2026-10-14-21-37.json", "webkit-2026-10-14-20-22.json"].sort(byRun), ["webkit-2026-10-14-20-22.json", "webkit-2026-10-14-21-37.json"]);
  // Names without -rN keep the plain order (results/ has hand-named older runs: runtime-mem-run1.json).
  const plain = ["runtime-mem.json", "runtime-mem-run1.json", "tile-crowd.json", "tile-crowd-t4-recheck.json", "tile-2026-10-14-18-49-metal.json", "tile-2026-10-14-18-49-metal-ecores.json"];
  assert.deepEqual([...plain].sort(byRun), [...plain].sort());
});

test("deviceResults: a half-written or broken file is skipped, not thrown", () => {
  const dir = join(tmp, "devices");
  mkdirSync(dir);
  writeFileSync(join(dir, "device-tile-a.json"), JSON.stringify({ userAgent: "A", body: {} }));
  writeFileSync(join(dir, "device-hop-b.json"), '{"userAgent": "B", "body": {"hops": [');
  writeFileSync(join(dir, "webkit-x.json"), "{}");
  assert.deepEqual(deviceResults(dir).map((x) => x.f), ["device-tile-a.json"]);
  assert.deepEqual(deviceResults(join(tmp, "none")), []);
});

test("hostLine: only a whole `pid N` / `gpupid N` line is a pid", () => {
  assert.deepEqual(hostLine("pid 4242"), { kind: "pid", pid: 4242 });
  assert.deepEqual(hostLine("gpupid 77"), { kind: "gpupid", pid: 77 });
  for (const l of ["pid 1", "pid 0", "pid -5", "pid 12 34", "pid 99999999999999999999", "console error x pid 12", " pid 12", "pid12"]) {
    assert.equal(hostLine(l).kind, "log", l);
  }
});

test("isWebContent: only a WebKit WebContent process may be stopped", () => {
  const cmd = (c) => () => c;
  assert.equal(isWebContent(5, cmd("/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent")), true);
  assert.equal(isWebContent(5, cmd("/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.Development.xpc/Contents/MacOS/com.apple.WebKit.WebContent.Development")), true);
  assert.equal(isWebContent(5, cmd("/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.GPU.xpc/Contents/MacOS/com.apple.WebKit.GPU")), false);
  assert.equal(isWebContent(5, cmd("/bin/zsh")), false);
  assert.equal(isWebContent(5, cmd(null)), false);
  // The real lookup: this test's own process is not one.
  assert.ok(processCommand(process.pid));
  assert.equal(isWebContent(process.pid), false);
});
