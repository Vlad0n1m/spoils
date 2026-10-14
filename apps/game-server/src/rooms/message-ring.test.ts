/**
 * Crash ring (WP-13, GS §8.3 A-10): each room keeps the last CRASH_RING client frames with their userId;
 * the crash log marks the ones within CRASH_AFTER_MSG_MS of the crash and lists their senders first.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/game-server/src/rooms/message-ring.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { C2S, INTEGRITY, type CrashReport } from "@extract/shared";
import {
  MessageRing,
  clearRings,
  crashRecord,
  crashReport,
  crashSenders,
  flushCrashFiles,
  frameType,
  registerRing,
  reportTickCrash,
  TICK_REPORT_EVERY_MS,
  tickCrashDue,
  writeCrashFile,
} from "./message-ring.js";

test("the ring keeps the last CRASH_RING frames, oldest first, heads only", () => {
  const r = new MessageRing();
  assert.equal(r.capacity, INTEGRITY.A10.CRASH_RING);
  for (let i = 0; i < INTEGRITY.A10.CRASH_RING + 5; i++) {
    r.push({ at: i, userId: `u${i}`, sessionId: `s${i}`, frame: new Uint8Array([13, i & 0xff, 1, 2, 3, 4, 5, 6, 7, 8, 9]) });
  }
  const es = r.entries();
  assert.equal(es.length, INTEGRITY.A10.CRASH_RING);
  assert.equal(es[0]!.userId, "u5");
  assert.equal(es.at(-1)!.userId, `u${INTEGRITY.A10.CRASH_RING + 4}`);
  assert.equal(es[0]!.head.length, 16, "8 bytes of head, never the payload");
  assert.equal(es[0]!.bytes, 11);
});

test("the crash report marks the senders of the last CRASH_AFTER_MSG_MS", () => {
  clearRings();
  const now = 1_000_000;
  const { ring, release } = registerRing("m1");
  ring.push({ at: now - INTEGRITY.A10.CRASH_AFTER_MSG_MS - 1, userId: "old", sessionId: "s1", frame: new Uint8Array([13]) });
  ring.push({ at: now - 100, userId: "suspect", sessionId: "s2", frame: new Uint8Array([13, 7]) });
  const text = crashReport(now);
  assert.match(text, /senders within .* ms: suspect$/m);
  assert.match(text, /! .* user=suspect/);
  assert.match(text, /^ {3}.* user=old/m);
  assert.equal(crashReport(now, "other").split("\n").length, 1, "only the asked room");
  release();
  assert.match(crashReport(now), /: none$/);
});

/** A ROOM_DATA frame of message `type` (Colyseus: protocol code, msgpack fixstr type, payload). */
const frame = (type: string, payload: number[] = [0x80]): Uint8Array =>
  new Uint8Array([13, 0xa0 | type.length, ...[...type].map((c) => c.charCodeAt(0)), ...payload]);

test("frame types: a room message's type is read from its head; anything else has none", () => {
  assert.equal(frameType(frame(C2S.INPUT)), C2S.INPUT);
  assert.equal(frameType(frame(C2S.INV_MOVE)), C2S.INV_MOVE);
  assert.equal(frameType(new Uint8Array([13, 7])), "", "a numeric type");
  assert.equal(frameType(new Uint8Array([10, 0xa3, 0x61, 0x62, 0x63])), "", "not a room message");
  assert.equal(frameType(new Uint8Array([13, 0xa5, 0x61])), "", "cut short");
});

test("crash report: the accounts with a non-input message in the window, most recent first; input points at nobody", () => {
  clearRings();
  const now = 5_000_000;
  const { ring, release } = registerRing("3f6c1a52-0000-4000-8000-000000000001");
  const W = INTEGRITY.A10.CRASH_AFTER_MSG_MS;
  ring.push({ at: now - W - 1, userId: "u-old", sessionId: "s0", frame: frame(C2S.INV_MOVE) });
  ring.push({ at: now - 900, userId: "u-a", sessionId: "s1", frame: frame(C2S.INV_DROP) });
  ring.push({ at: now - 800, userId: "u-a", sessionId: "s1", frame: frame(C2S.INV_DROP) });
  for (let i = 0; i < 20; i++) ring.push({ at: now - 600 + i, userId: "u-runner", sessionId: "s2", frame: frame(C2S.INPUT) });
  ring.push({ at: now - 50, userId: "u-b", sessionId: "s3", frame: frame(C2S.INTERACT) });
  const s = crashSenders(now);
  assert.deepEqual(s.map((x) => [x.userId, x.msgs, x.type]), [["u-b", 1, C2S.INTERACT], ["u-a", 2, C2S.INV_DROP]]);
  const r = crashRecord(now, "process", new Error("boom\nstack"), null, "gs-1")!;
  assert.equal(r.error, "Error: boom");
  assert.equal(r.server, "gs-1");
  assert.equal(r.senders[0]!.userId, "u-b");
  release();
  const { ring: r2, release: rel2 } = registerRing("3f6c1a52-0000-4000-8000-000000000002");
  for (let i = 0; i < 5; i++) r2.push({ at: now - i, userId: "u-runner", sessionId: "s2", frame: frame(C2S.INPUT) });
  assert.equal(crashRecord(now, "tick", "x", null), null, "only input: no report");
  rel2();
});

test("a busy room: input and pings from everyone neither push the culprit's message out nor point at anyone", () => {
  clearRings();
  const now = 9_000_000;
  const { ring, release } = registerRing("3f6c1a52-0000-4000-8000-000000000009");
  // The culprit's message 5 s before the crash; then 20 players' input (30 a second) and pings (every 2 s).
  ring.push({ at: now - 5_000, userId: "u-culprit", sessionId: "c", frame: frame(C2S.INV_MOVE) });
  for (let t = now - 4_999; t <= now; t += 33) {
    for (let p = 0; p < 20; p++) ring.push({ at: t, userId: `u-${p}`, sessionId: `s${p}`, frame: frame(C2S.INPUT) });
  }
  for (let p = 0; p < 20; p++) ring.push({ at: now - 100 - p, userId: `u-${p}`, sessionId: `s${p}`, frame: frame(C2S.PING) });
  assert.deepEqual(crashSenders(now).map((x) => [x.userId, x.type]), [["u-culprit", C2S.INV_MOVE]]);
  const es = ring.entries();
  assert.equal(es.length, 1 + INTEGRITY.A10.CRASH_RING, "the culprit's message and the last routine frames, both kept");
  assert.ok(es.every((e, i) => i === 0 || es[i - 1]!.at <= e.at), "oldest first");
  release();
});

test("a dying process leaves its report on disk; the next boot posts it and deletes it once taken", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "crash-test-"));
  try {
    const r: CrashReport = { server: "gs", at: 1_700_000_000_000, kind: "process", matchId: null, error: "E", senders: [] };
    writeCrashFile(r, dir);
    writeCrashFile({ ...r, at: r.at + 1 }, dir);
    assert.equal(readdirSync(dir).length, 2);
    const seen: number[] = [];
    // The web is down for the first: kept; the second goes through.
    let calls = 0;
    const n1 = await flushCrashFiles(dir, async (x) => {
      calls++;
      if (calls === 1) return { status: "failed", error: "down" };
      seen.push(x.at);
      return { status: "ok", body: {} };
    });
    assert.equal(n1, 1);
    assert.deepEqual(seen, [r.at + 1]);
    assert.equal(readdirSync(dir).length, 1, "the unsent one waits for the next boot");
    const n2 = await flushCrashFiles(dir, async () => ({ status: "ok", body: {} }));
    assert.equal(n2, 1);
    assert.equal(readdirSync(dir).length, 0);
    assert.equal(await flushCrashFiles(path.join(dir, "missing")), 0, "no directory, nothing to do");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tick failure is reported at once when someone sent a message", async () => {
  clearRings();
  const posted: CrashReport[] = [];
  const { ring, release } = registerRing("3f6c1a52-0000-4000-8000-000000000003");
  ring.push({ at: 1_000, userId: "u-x", sessionId: "s", frame: frame(C2S.RELOAD) });
  reportTickCrash("3f6c1a52-0000-4000-8000-000000000003", new Error("tick"), 2_000, async (r) => {
    posted.push(r);
    return { status: "ok", body: {} };
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(posted.length, 1);
  assert.equal(posted[0]!.kind, "tick");
  assert.equal(posted[0]!.matchId, "3f6c1a52-0000-4000-8000-000000000003");
  release();
});

test("a tick that keeps failing is reported once per TICK_REPORT_EVERY_MS per room, not 30 times a second", () => {
  clearRings();
  const id = "3f6c1a52-0000-4000-8000-00000000000a";
  const { release } = registerRing(id);
  const t0 = 50_000_000;
  let due = 0;
  for (let k = 0; k < 30 * 60; k++) if (tickCrashDue(id, t0 + k * 33)) due++;
  assert.equal(due, 1, "a minute of failing ticks: one report");
  assert.equal(tickCrashDue(id, t0 + TICK_REPORT_EVERY_MS), true);
  assert.equal(tickCrashDue("3f6c1a52-0000-4000-8000-00000000000b", t0), true, "another room on its own");
  release();
  assert.equal(tickCrashDue(id, t0 + TICK_REPORT_EVERY_MS + 1), true, "a new room under the id starts afresh");
});
