/**
 * WP-6: getting bench results off a phone (docs/HEX_BENCH.md §7.2).
 *
 * `navigator.clipboard` exists only in a secure context (https, http://localhost — e.g. through
 * `adb reverse`), not on http://<lan-ip>:8787 or on /dev/hex-bench opened over the LAN. So:
 * - copyText tries the Clipboard API, then a selected textarea + execCommand("copy") (still supported by
 *   Chrome, Android WebView and Safari for a click), and says which one worked or that it failed;
 * - sendResults POSTs the JSON to the bench server (scripts/bench/run-browser.mjs --serve saves it in
 *   scripts/bench/out/device-*.json) — works from any context, an opaque-origin iframe included (a simple
 *   text/plain request, no preflight);
 * - downloadJson saves it as a file (the dev page, which has no bench server).
 */

export type CopyResult = "clipboard" | "execCommand" | "failed";

export async function copyText(text: string): Promise<CopyResult> {
  try {
    if (window.isSecureContext && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return "clipboard";
    }
  } catch {
    // Permission denied or no focus: try the selection below.
  }
  let ta: HTMLTextAreaElement | null = null;
  try {
    ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "0";
    ta.style.top = "0";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    return document.execCommand("copy") ? "execCommand" : "failed";
  } catch {
    return "failed";
  } finally {
    // Also when select or execCommand throws: an invisible textarea left in the corner would take taps.
    ta?.remove();
  }
}

export function copyStatus(r: CopyResult): string {
  if (r === "clipboard") return "Copied";
  if (r === "execCommand") return "Copied (fallback copy)";
  return "Copy failed: use Send, or select the JSON below and copy it by hand";
}

/** POST the JSON to the bench server; resolves with the file name it saved. */
export async function sendResults(base: string, kind: string, json: string): Promise<string> {
  const res = await fetch(`${base}/results?kind=${encodeURIComponent(kind)}`, {
    method: "POST",
    headers: { "content-type": "text/plain;charset=utf-8" },
    body: json,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { file?: string };
  return body.file ?? "?";
}

/** Save the JSON as a file (no secure context needed; iOS opens it in a tab or Files). */
export function downloadJson(name: string, json: string): void {
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
