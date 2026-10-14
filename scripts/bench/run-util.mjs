// Helpers of run-browser.mjs that touch files and processes (docs/HEX_BENCH.md §7), here so that
// run-util.test.mjs (pnpm test:infra) can hold them: run-browser.mjs itself starts a server on import.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A stamp for this run's result files (`<suite>-<stamp>.json`, `partial-<suite>-<stamp>.json`) that names
 * no file of `outDir` yet: `base` (minute resolution, as report.mjs expects), else `base-r2`, `base-r3`, …
 * (report.mjs orders `-rN` after the bare name: see `byRun`). Two runs started in the same minute with the
 * same GPU and flags wrote the same names, and the second replaced the first run's results.
 * @param {string} outDir
 * @param {string} base
 */
export function uniqueStamp(outDir, base) {
  const names = existsSync(outDir) ? readdirSync(outDir) : [];
  const taken = (s) => names.some((n) => n.endsWith(`-${s}.json`));
  if (!taken(base)) return base;
  for (let k = 2; ; k++) if (!taken(`${base}-r${k}`)) return `${base}-r${k}`;
}

/**
 * Sort order of result file names, oldest first: plain string order of the names, except that a repeat of
 * a stamp (`-rN`, see uniqueStamp) sorts right after its bare name, in N order — plain order puts `x-r2.json`
 * before `x.json`. Names without `-rN` keep exactly the plain order (the hand-named files of results/ too).
 * @param {string} a
 * @param {string} b
 */
export function byRun(a, b) {
  const split = (n) => {
    const m = /^(.*)-r(\d+)\.json$/.exec(n);
    return m ? { base: `${m[1]}.json`, k: Number(m[2]) } : { base: n, k: 1 };
  };
  const x = split(a);
  const y = split(b);
  return x.base < y.base ? -1 : x.base > y.base ? 1 : x.k - y.k;
}

/**
 * The device results of `outDir` (device-*.json of POST /results), parsed. A file that does not parse (a
 * bench server of another process still writing it, a stray edit) is left out of this listing and shows up
 * in a later one: one such file must not end a run that waits for results.
 * @param {string} outDir
 * @returns {{ f: string, d: any }[]}
 */
export function deviceResults(outDir) {
  if (!existsSync(outDir)) return [];
  /** @type {{ f: string, d: any }[]} */
  const out = [];
  for (const f of readdirSync(outDir)) {
    if (!f.startsWith("device-") || !f.endsWith(".json")) continue;
    try {
      out.push({ f, d: JSON.parse(readFileSync(join(outDir, f), "utf8")) });
    } catch {
      /* not complete yet, or not JSON */
    }
  }
  return out;
}

/**
 * One stdout line of webkit-host.swift: the WebContent pid (`pid N`), the GPU process pid (`gpupid N`), or a
 * log line. Only a positive integer is a pid.
 * @param {string} line
 * @returns {{ kind: "pid" | "gpupid", pid: number } | { kind: "log", text: string }}
 */
export function hostLine(line) {
  const m = /^(pid|gpupid) (\d+)$/.exec(line);
  const pid = m ? Number(m[2]) : 0;
  if (m && Number.isSafeInteger(pid) && pid > 1) return { kind: /** @type {"pid" | "gpupid"} */ (m[1]), pid };
  return { kind: "log", text: line };
}

/**
 * The executable of a live process (`ps -o comm=`), or null.
 * @param {number} pid
 */
export function processCommand(pid) {
  try {
    return execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Is `pid` a WebKit WebContent process? --duty SIGSTOPs the pid webkit-host reports; anything else (a
 * stale or garbled pid) must never be stopped.
 * @param {number} pid
 * @param {(pid: number) => string | null} [command]
 */
export function isWebContent(pid, command = processCommand) {
  return /com\.apple\.WebKit\.WebContent/.test(command(pid) ?? "");
}
