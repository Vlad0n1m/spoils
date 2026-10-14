import { mkdir, open, readFile, rename, rm, statfs } from "node:fs/promises";
import path from "node:path";

/**
 * Replay chunks on disk (HEX_WORLD.md §13, WP-13): with REPLAY_DIR set, each chunk lives in
 * <REPLAY_DIR>/<match_id>/<seq>.bin and its replay_chunks row (data null) is the index. Without it the
 * chunk stays in the row (dev, tests, the alpha before the move). The path is derived from the ids only:
 * the match id is a checked uuid and the seq an integer, so nothing from a request ever names a file.
 *
 * Disk budget (REPLAY_DISK_BUDGET_GB): the bytes the replays may take. replays-retention alerts at
 * INTEGRITY.REPLAYS.DISK_ALERT of it and deletes the oldest unpinned replays from DISK_PURGE on
 * (lib/integrity/replay-pins.ts). Unset, the share is the REPLAY_DIR volume's (statfs): alerts only, no
 * deletion (other data on the volume may keep it over the line whatever the replays give back).
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function replayDir(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const d = env.REPLAY_DIR?.trim();
  return d ? path.resolve(d) : null;
}

export function replayBudgetBytes(env: Readonly<Record<string, string | undefined>> = process.env): number | null {
  const gb = Number(env.REPLAY_DISK_BUDGET_GB?.trim());
  return Number.isFinite(gb) && gb > 0 ? Math.floor(gb * 1024 ** 3) : null;
}

export function chunkPath(dir: string, matchId: string, seq: number): string {
  const id = matchId.toLowerCase();
  if (!UUID_RE.test(id) || !Number.isSafeInteger(seq) || seq < 0) throw new Error("replay chunk path: bad id");
  return path.join(dir, id, `${seq}.bin`);
}

/** Writes a chunk atomically (temp file, fsync, rename). */
export async function writeChunkFile(dir: string, matchId: string, seq: number, data: Buffer): Promise<void> {
  const file = chunkPath(dir, matchId, seq);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const fh = await open(tmp, "w", 0o640);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, file);
}

/** The chunk's bytes, or null when the file is gone. */
export async function readChunkFile(dir: string, matchId: string, seq: number): Promise<Buffer | null> {
  try {
    return await readFile(chunkPath(dir, matchId, seq));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Removes a replay's directory (no error when it is not there). */
export async function removeReplayFiles(dir: string, matchId: string): Promise<void> {
  const id = matchId.toLowerCase();
  if (!UUID_RE.test(id)) return;
  await rm(path.join(dir, id), { recursive: true, force: true });
}

/** Used share of the REPLAY_DIR volume (0..1), or null when it cannot be read. */
export async function volumeUsedShare(dir: string): Promise<number | null> {
  try {
    const s = await statfs(dir);
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bavail) * Number(s.bsize);
    return total > 0 ? Math.min(1, Math.max(0, (total - free) / total)) : null;
  } catch {
    return null;
  }
}
