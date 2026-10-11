import type { Room, SeatReservation } from "colyseus.js";

/**
 * After the matchmaker answered with a seat (the HTTP 200 of the join), the room must attach (the
 * WebSocket opens and the room's JOIN_ROOM arrives) within this long, else the join fails with
 * ROOM_ATTACH_TIMEOUT and the screen shows the join-failure text with Try again. Before this the
 * battle screen stayed on "Dropping in…" for good when the socket never opened (E2E 12.10). It equals
 * the server's seat reservation (Colyseus' default 15 s): a socket that opens later finds its seat
 * gone, so it can never attach behind the retry's back.
 */
export const ROOM_ATTACH_TIMEOUT_MS = 15_000;
/** The reason of a join whose room did not attach in time (errorCodeAndReason reads it). */
export const ROOM_ATTACH_TIMEOUT = "room_attach_timeout";

/** What joinRoomById needs of a colyseus.js Client (its public matchmaking HTTP and seat API). */
export interface SeatClient {
  http: { post(path: string, options: { headers: Record<string, string>; body: string }): Promise<{ data: unknown }> };
  consumeSeatReservation<T>(seat: SeatReservation, rootSchema?: new (...args: never[]) => T): Promise<Room<T>>;
}

/** An Error with the colyseus.js `code` (ServerError / MatchMakeError shape). */
function joinError(message: string, code?: number): Error & { code?: number } {
  const e: Error & { code?: number } = new Error(message);
  if (code !== undefined) e.code = code;
  return e;
}

/**
 * colyseus.js `client.joinById` in its two steps, with a deadline on the second: the matchmake
 * request (the server admits the raider there: its errors come back as from joinById), then the
 * seat's attach, which must finish within `attachMs`. A room that attaches after the deadline is
 * left at once.
 */
export async function joinRoomById<T>(
  client: SeatClient,
  roomId: string,
  options: object,
  rootSchema?: new (...args: never[]) => T,
  attachMs: number = ROOM_ATTACH_TIMEOUT_MS,
): Promise<Room<T>> {
  const res = await client.http.post(`matchmake/joinById/${encodeURIComponent(roomId)}`, {
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(options),
  });
  const seat = res.data as (SeatReservation & { error?: unknown; code?: unknown }) | null;
  if (!seat || typeof seat !== "object") throw joinError("matchmake_bad_answer");
  if (seat.error) throw joinError(String(seat.error), typeof seat.code === "number" ? seat.code : undefined);
  const attach = client.consumeSeatReservation<T>(seat, rootSchema);
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late = true;
      reject(joinError(ROOM_ATTACH_TIMEOUT));
    }, attachMs);
  });
  attach.then(
    (room) => {
      if (late) void room.leave().catch(() => {});
    },
    () => {},
  );
  try {
    return await Promise.race([attach, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
