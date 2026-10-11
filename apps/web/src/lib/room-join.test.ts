/**
 * joinRoomById: colyseus.js joinById with a deadline on the attach after the matchmake answer.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/room-join.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Room, SeatReservation } from "colyseus.js";
import { describeJoinFailure, errorCodeAndReason } from "./room-exit";
import { ROOM_ATTACH_TIMEOUT, ROOM_ATTACH_TIMEOUT_MS, joinRoomById, type SeatClient } from "./room-join";

const SEAT: SeatReservation = { room: { roomId: "r1", name: "battle", clients: 0, maxClients: 64, metadata: null } as never, sessionId: "s1" };

/**
 * A fake client: the matchmake answers `answer` (or throws `throws`); the attach resolves after
 * `attachMs`, or when the test calls attach() (attachMs null).
 */
function fakeClient(o: { answer?: unknown; throws?: unknown; attachMs: number | null }) {
  const calls: { posts: Array<{ path: string; body: unknown }>; seats: SeatReservation[]; left: number } = { posts: [], seats: [], left: 0 };
  const room = {
    leave: async () => {
      calls.left++;
      return 1000;
    },
  } as unknown as Room<unknown>;
  let attach = () => {};
  const client: SeatClient = {
    http: {
      post: async (path, opts) => {
        calls.posts.push({ path, body: JSON.parse(opts.body) });
        if (o.throws) throw o.throws;
        return { data: o.answer ?? SEAT };
      },
    },
    consumeSeatReservation: <T,>(seat: SeatReservation) => {
      calls.seats.push(seat);
      return new Promise<Room<T>>((resolve) => {
        attach = () => resolve(room as Room<T>);
        if (o.attachMs !== null) setTimeout(attach, o.attachMs);
      });
    },
  };
  return { client, calls, room, attach: () => attach() };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("joinRoomById", () => {
  it("the matchmake request of joinById, then the seat's attach", async () => {
    const { client, calls, room } = fakeClient({ attachMs: 5 });
    const joined = await joinRoomById(client, "r1", { ticket: "t", mapHash: "h" }, undefined, 200);
    assert.equal(joined, room);
    assert.deepEqual(calls.posts, [{ path: "matchmake/joinById/r1", body: { ticket: "t", mapHash: "h" } }]);
    assert.deepEqual(calls.seats, [SEAT]);
    assert.equal(calls.left, 0);
  });

  it("a room that does not attach in time fails with ROOM_ATTACH_TIMEOUT (Try again), and is left if it attaches later", async () => {
    assert.equal(ROOM_ATTACH_TIMEOUT_MS, 15_000, "the server's seat reservation");
    const fake = fakeClient({ attachMs: null });
    const err = await joinRoomById(fake.client, "r1", {}, undefined, 10).then(() => null, (e: unknown) => e);
    assert.ok(err, "rejected while the room has not attached");
    const { code, reason } = errorCodeAndReason(err);
    assert.equal(reason, ROOM_ATTACH_TIMEOUT);
    const exit = describeJoinFailure(code, reason);
    assert.equal(exit.action, "retry");
    assert.equal(exit.title, "Couldn't drop in");
    assert.equal(fake.calls.left, 0);
    fake.attach();
    await sleep(0);
    assert.equal(fake.calls.left, 1, "the late room is left at once");
  });

  it("a socket that never opens still ends in the deadline", async () => {
    const { client } = fakeClient({ attachMs: null });
    await assert.rejects(joinRoomById(client, "r1", {}, undefined, 10), (e: Error) => e.message === ROOM_ATTACH_TIMEOUT);
  });

  it("matchmake refusals come back as from joinById (code + reason), with no deadline started", async () => {
    const thrown = Object.assign(new Error("world_full"), { code: 503 });
    const { client, calls } = fakeClient({ throws: thrown, attachMs: 1 });
    await assert.rejects(joinRoomById(client, "r1", {}, undefined, 10), (e) => e === thrown);
    assert.equal(calls.seats.length, 0);
    const answered = fakeClient({ answer: { error: "entry_closed", code: 4216 }, attachMs: 1 });
    const err = await joinRoomById(answered.client, "r1", {}, undefined, 10).then(() => null, (e: unknown) => e);
    assert.deepEqual(errorCodeAndReason(err), { code: 4216, reason: "entry_closed" });
    assert.equal(answered.calls.seats.length, 0);
  });
});
