// duty.c (run-browser.mjs --duty): SIGSTOP / SIGCONT slices of whole processes. The one thing it must never
// do is leave a process stopped — the page of a bench run, or (before the pid checks) anything else. macOS
// only (mach_absolute_time); skipped elsewhere (the CI runner is Linux).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(os.tmpdir(), "bench-duty-"));
const exe = join(tmp, "duty");
let skip = process.platform !== "darwin" ? "macOS only (mach_absolute_time)" : "";
before(() => {
  if (skip) return;
  try {
    execFileSync("cc", ["-O2", "-o", exe, join(here, "duty.c")], { stdio: "pipe" });
  } catch (err) {
    skip = `no C compiler: ${String(err).slice(0, 80)}`;
  }
});
after(() => rmSync(tmp, { recursive: true, force: true }));

/** @param {number} pid */
const stat = (pid) => {
  try {
    return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};

/** A child that only sleeps: something to slice. */
function victim() {
  const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  return c;
}

/**
 * @param {import("node:child_process").ChildProcess} c
 * @returns {Promise<{ code: number | null, out: string }>}
 */
function finished(c) {
  let out = "";
  c.stdout?.on("data", (d) => (out += d));
  return new Promise((ok) => c.once("exit", (code) => ok({ code, out })));
}

test("duty: SIGTERM ends it with the process continued, and it reports the rate it achieved", async (t) => {
  if (skip) return t.skip(skip);
  const v = victim();
  try {
    const d = spawn(exe, ["1000", "4", String(v.pid)], { stdio: ["ignore", "pipe", "pipe"] });
    const done = finished(d);
    await new Promise((r) => setTimeout(r, 600));
    d.kill("SIGTERM");
    const { code, out } = await done;
    assert.equal(code, 0);
    // Stopped is "T" in ps; after duty it must run (or sleep) again.
    await new Promise((r) => setTimeout(r, 50));
    assert.doesNotMatch(stat(/** @type {number} */ (v.pid)), /T/, "the process was left stopped");
    const m = /duty cycles (\d+) run_ms (\d+) stop_ms (\d+) rate ([\d.]+)/.exec(out);
    assert.ok(m, out);
    assert.ok(Number(m[1]) > 5, out);
    // The printed rate is the measured one ((run + stop) / run). 4× nominal: each stop is sized from the
    // totals; on a loaded machine the slices overshoot and it lands lower — run-browser.mjs records it.
    const [run, stop, rate] = [Number(m[2]), Number(m[3]), Number(m[4])];
    assert.ok(Math.abs(rate - (run + stop) / run) < 0.05, out);
    assert.ok(rate > 2 && rate < 5, out);
  } finally {
    v.kill("SIGKILL");
  }
});

test("duty: ends by itself once every pid is gone; a bad command line is refused", async (t) => {
  if (skip) return t.skip(skip);
  const v = victim();
  const d = spawn(exe, ["1000", "6", String(v.pid)], { stdio: ["ignore", "pipe", "pipe"] });
  const done = finished(d);
  await new Promise((r) => setTimeout(r, 200));
  v.kill("SIGKILL");
  const timer = setTimeout(() => d.kill("SIGKILL"), 5000);
  const { code } = await done;
  clearTimeout(timer);
  assert.equal(code, 0, "duty did not notice that its pid is gone");
  for (const argv of [["1000", "4"], ["50", "4", "1234"], ["1000", "0.5", "1234"]]) {
    assert.equal(await finished(spawn(exe, argv, { stdio: ["ignore", "pipe", "pipe"] })).then((r) => r.code), 2, argv.join(" "));
  }
});
