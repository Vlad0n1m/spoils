// dist/ → build.zip (index.html at the zip root), the archive iDos takes in begin_build_upload →
// `curl -T build.zip "<upload_url>"` → finish_build_upload (docs/IDOS_EDITION.md). Uses the system
// `zip` (macOS / Linux); skips dotfiles such as .well-known and .gitkeep.
import { execFileSync } from "node:child_process";
import { existsSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const dist = path.join(root, "dist");
const out = path.join(root, "build.zip");

if (!existsSync(path.join(dist, "index.html"))) {
  console.error("dist/index.html is missing: run `npm run build` first.");
  process.exit(1);
}
rmSync(out, { force: true });
execFileSync("zip", ["-qr", out, ".", "-x", ".*", "*/.*"], { cwd: dist, stdio: "inherit" });
console.log(`${out} (${(statSync(out).size / 1024 / 1024).toFixed(1)} MB)`);
