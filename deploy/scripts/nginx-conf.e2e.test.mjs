// `nginx -t` of the committed nginx files on the nginx version of the VPS (HEX_WORLD_PLAN §1 WP-17, the
// final part: "nginx -t на версии nginx VPS"). The VPS runs nginx 1.28 (Ubuntu 26.04 package; docs/IDOS_EDITION.md
// §9.0.1); the official nginx:1.28 image (Debian, the same core and http modules the files use: ssl,
// proxy_cache, limit_req / limit_conn, map, ssl_reject_handshake) stands in for it. The files go in as
// they are installed there: the catch-all once per host, spoils.conf, then spoils-idos-redirect.conf (it
// uses spoils.conf's upstreams, zones and map) — only SPOILS_DOMAIN and the certificates are test values.
// Never touches the VPS. Needs a docker daemon (pulls the image once); skipped without one locally,
// required in CI. NGINX_VPS_IMAGE overrides the image (e.g. after an nginx upgrade on the VPS).
//
//   apps/game-server/node_modules/.bin/tsx --test deploy/scripts/nginx-conf.e2e.test.mjs
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
/** The nginx of the VPS (docs/IDOS_EDITION.md §9.0.1: nginx 1.28). */
export const VPS_NGINX_IMAGE = process.env.NGINX_VPS_IMAGE || "nginx:1.28";

const daemon = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8" });
const haveDocker = daemon.status === 0;
const skip = haveDocker || process.env.CI === "true" ? false : "no docker daemon";
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8", timeout: 300_000 });

let tmp;

function cert(dir, cn, sans) {
  mkdirSync(dir, { recursive: true });
  const r = spawnSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${cn}`,
      "-addext", `subjectAltName=${sans.map((s) => `DNS:${s}`).join(",")}`,
      "-keyout", path.join(dir, "privkey.pem"), "-out", path.join(dir, "fullchain.pem")],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
}

before(() => {
  if (skip) return;
  assert.ok(haveDocker, `docker daemon required in CI: ${daemon.stderr}`);
  tmp = mkdtempSync(path.join(os.tmpdir(), "spoils-nginx-t-"));
  mkdirSync(path.join(tmp, "conf.d"));
  const conf = (name) => readFileSync(path.join(root, "deploy/nginx", name), "utf8").replaceAll("SPOILS_DOMAIN", "spoils.test");
  writeFileSync(path.join(tmp, "conf.d/00-catch-all.conf"), conf("catch-all.conf"));
  writeFileSync(path.join(tmp, "conf.d/10-spoils.conf"), conf("spoils.conf"));
  writeFileSync(path.join(tmp, "conf.d/20-spoils-idos-redirect.conf"), conf("spoils-idos-redirect.conf"));
  // The image's own default.conf claims default_server on :80, like the distribution's default site the
  // catch-all's header says to remove: an empty file in its place.
  writeFileSync(path.join(tmp, "conf.d/default.conf"), "");
  cert(path.join(tmp, "live/spoils.test"), "spoils.test", ["spoils.test", "game.spoils.test"]);
  cert(path.join(tmp, "live/idos.spoils.test"), "idos.spoils.test", ["idos.spoils.test", "game-idos.spoils.test"]);
});

after(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

test(`nginx -t: catch-all.conf + spoils.conf + spoils-idos-redirect.conf on the VPS nginx (${VPS_NGINX_IMAGE})`, { skip }, () => {
  const r = docker(
    "run", "--rm",
    "-v", `${path.join(tmp, "conf.d")}:/etc/nginx/conf.d:ro`,
    "-v", `${path.join(tmp, "live")}:/etc/letsencrypt/live:ro`,
    VPS_NGINX_IMAGE, "sh", "-c", "nginx -v 2>&1; nginx -t 2>&1",
  );
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  const version = /nginx version: nginx\/(\d+\.\d+)\.\d+/.exec(out)?.[1];
  assert.ok(version, out);
  if (!process.env.NGINX_VPS_IMAGE) assert.equal(version, "1.28", "the image is the VPS's nginx 1.28");
  assert.match(out, /syntax is ok/);
  assert.match(out, /test is successful/);
  // A deprecation or a conflicting server name on the VPS's version shows up as [warn]: none allowed.
  assert.doesNotMatch(out, /\[warn\]/, out);
});
