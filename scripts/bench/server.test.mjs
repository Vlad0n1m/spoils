// The WP-6 bench server (server.mjs): what a phone or a stray client can send it. A device run goes through
// this server for half an hour; one bad request must not end it (15.10: GET /bench/%E0 threw URIError in the
// request handler and the process exited).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import os from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { iframeHostHtml, resolveServePath, startServer } from "./server.mjs";

const tmp = mkdtempSync(join(os.tmpdir(), "bench-server-"));
const benchDir = join(tmp, "bench");
const publicDir = join(tmp, "public");
const outDir = join(tmp, "out");
mkdirSync(join(benchDir, "hop-proto"), { recursive: true });
mkdirSync(publicDir, { recursive: true });
writeFileSync(join(benchDir, "page.html"), "<p>bench</p>");
writeFileSync(join(benchDir, "hop-proto", "index.html"), "<p>hop</p>");
writeFileSync(join(publicDir, "sprite.png"), "png");
writeFileSync(join(tmp, "secret.txt"), "outside");

/** @type {import("node:http").Server} */
let server;
let base = "";
before(async () => {
  server = await startServer({ host: "127.0.0.1", port: 0, outDir, benchDir, publicDir, log: () => {} });
  const addr = /** @type {import("node:net").AddressInfo} */ (server.address());
  base = `http://127.0.0.1:${addr.port}`;
});
after(() => {
  server.close();
  rmSync(tmp, { recursive: true, force: true });
});

/**
 * A raw request line, so the path reaches the server exactly as written (fetch would normalise it).
 * @param {string} path
 */
function rawGet(path) {
  const { port } = new URL(base);
  return new Promise((ok, fail) => {
    const s = connect(Number(port), "127.0.0.1", () => s.end(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    let data = "";
    s.on("data", (d) => (data += d));
    s.on("end", () => ok(Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0)));
    s.on("error", fail);
  });
}

/**
 * A raw POST with the given headers (a declared length the body does not have): the status code.
 * @param {string} path
 * @param {string} body
 * @param {Record<string, string>} headers
 */
function rawPost(path, body, headers) {
  const { port } = new URL(base);
  const head = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
  return new Promise((ok, fail) => {
    const s = connect(Number(port), "127.0.0.1", () => s.write(`POST ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n${head}\r\n${body}`));
    let data = "";
    s.on("data", (d) => {
      data += d;
      const m = /^HTTP\/1\.1 (\d+)/.exec(data);
      if (m) {
        s.destroy();
        ok(Number(m[1]));
      }
    });
    s.on("error", fail);
  });
}

test("serves the bench pages, a directory's index.html and the public files, with CORS", async () => {
  const r = await fetch(`${base}/bench/page.html`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  assert.equal(await r.text(), "<p>bench</p>");
  assert.equal(await (await fetch(`${base}/bench/hop-proto/`)).text(), "<p>hop</p>");
  assert.equal((await fetch(`${base}/sprite.png`)).headers.get("content-type"), "image/png");
});

test("a malformed %-escape is a 400 and the server keeps serving", async () => {
  for (const path of ["/bench/%E0", "/%E0%A4%A", "/bench/%", "/bench/%zz"]) assert.equal(await rawGet(path), 400, path);
  assert.equal((await fetch(`${base}/bench/page.html`)).status, 200);
});

test("nothing outside the two roots is served", async () => {
  for (const path of ["/bench/..%2f..%2fsecret.txt", "/bench/%2e%2e/%2e%2e/secret.txt", "/..%2fsecret.txt", "/bench/../secret.txt", "/bench/page.html%00.png"]) {
    assert.equal(await rawGet(path), 404, path);
  }
  assert.equal(resolveServePath(benchDir, "..%2fsecret.txt"), null);
  assert.equal(resolveServePath(benchDir, "%E0"), null);
  assert.equal(resolveServePath(benchDir, "page.html"), join(benchDir, "page.html"));
});

test("POST /results saves JSON under a made-up name; not JSON is a 400", async () => {
  const ok = await fetch(`${base}/results?kind=tile/../../x`, { method: "POST", body: JSON.stringify({ a: 1 }), headers: { "user-agent": "Phone/1 (../evil)" } });
  assert.equal(ok.status, 201);
  const { file } = /** @type {{ file: string }} */ (await ok.json());
  assert.match(file, /^device-tilex-[\w-]+\.json$/);
  assert.deepEqual(readdirSync(outDir), [file]);
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, file), "utf8")).body, { a: 1 });
  assert.equal((await fetch(`${base}/results`, { method: "POST", body: "{" })).status, 400);
  assert.equal((await fetch(`${base}/results`)).status, 405);
});

test("POST /results: sends in the same millisecond from the same browser are separate files, none lost", async () => {
  const before = new Set(readdirSync(outDir));
  const sends = Array.from({ length: 12 }, (_, i) =>
    fetch(`${base}/results?kind=hop`, { method: "POST", body: JSON.stringify({ i }), headers: { "user-agent": "SamePhone/1" } }).then(async (r) => {
      assert.equal(r.status, 201);
      return /** @type {{ file: string }} */ (await r.json()).file;
    }),
  );
  const files = await Promise.all(sends);
  assert.equal(new Set(files).size, 12);
  const fresh = readdirSync(outDir).filter((f) => !before.has(f));
  assert.equal(fresh.length, 12);
  const got = fresh.map((f) => JSON.parse(readFileSync(join(outDir, f), "utf8")).body.i).sort((a, b) => a - b);
  assert.deepEqual(got, Array.from({ length: 12 }, (_, i) => i));
});

test("POST /results: over 4 MB is a 413 by the declared length too; the inbox stops at its cap with a 507", async () => {
  const big = await rawPost("/results?kind=tile", "{}", { "content-length": String(5 * 1024 * 1024) });
  assert.equal(big, 413);
  const capDir = join(tmp, "cap-out");
  const small = await startServer({ host: "127.0.0.1", port: 0, outDir: capDir, benchDir, publicDir, log: () => {}, maxResultsBytes: 600 });
  try {
    const at = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (small.address()).port}`;
    const send = () => fetch(`${at}/results?kind=tile`, { method: "POST", body: JSON.stringify({ pad: "x".repeat(200) }) });
    assert.equal((await send()).status, 201);
    const full = await send();
    assert.equal(full.status, 507);
    assert.equal(readdirSync(capDir).length, 1);
  } finally {
    small.close();
  }
});

test("the results are not served, even when the out dir sits inside the /bench/ root", async () => {
  const inside = join(benchDir, "out");
  mkdirSync(inside, { recursive: true });
  writeFileSync(join(inside, "device-tile-x.json"), JSON.stringify({ from: "192.168.1.20" }));
  const s = await startServer({ host: "127.0.0.1", port: 0, outDir: inside, benchDir, publicDir, log: () => {} });
  try {
    const at = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (s.address()).port}`;
    assert.equal((await fetch(`${at}/bench/out/device-tile-x.json`)).status, 404);
    assert.equal((await fetch(`${at}/bench/out/`)).status, 404);
    assert.equal((await fetch(`${at}/bench/page.html`)).status, 200);
  } finally {
    s.close();
  }
});

test("the stand-in network answers with CORS after the delay", async () => {
  const t0 = performance.now();
  const r = await fetch(`${base}/mock/delay?ms=60`);
  assert.equal(r.status, 204);
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  assert.ok(performance.now() - t0 >= 55);
});

test("the iframe host frames only http(s) and keeps the sandbox tokens", () => {
  const html = iframeHostHtml(new URL("http://x/iframe-host?src=http://localhost:1/a?b=1%26c=2&sandbox=allow-scripts%22%3E%3Cscript%3E"));
  assert.match(html, /src="http:\/\/localhost:1\/a\?b=1&amp;c=2"/);
  assert.match(html, /sandbox="allow-scriptsscript"/);
  assert.match(iframeHostHtml(new URL("http://x/iframe-host?src=javascript:alert(1)")), /src="about:blank"/);
  assert.doesNotMatch(iframeHostHtml(new URL("http://x/iframe-host?src=http://a")), /sandbox=/);
});
