/**
 * Maintenance window reader and lobby gate (lib/maintenance/window.ts, HW §15, WP-17). No database:
 * the reader gets a fake `execute`. The same reader against a real database: the round trip with
 * deploy/scripts/maintenance.sh (schedule, cancel) in deploy/scripts/deploy-db.test.mjs, and the routes
 * (GET /api/maintenance, the Steppe join gate of POST /api/world/join) in maintenance-routes.test.ts.
 *
 *   cd apps/web && ../game-server/node_modules/.bin/tsx --test src/lib/maintenance/window.test.ts
 */
import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  gateWorldJoin,
  lobbyClosed,
  bannerClock,
  maintenanceBannerText,
  maintenanceDto,
  maintenancePhase,
  parseMaintenanceWindow,
  readMaintenanceWindow,
  resetMaintenanceCache,
  type MaintenanceWindow,
} from "./window";

const AT = Date.parse("2026-11-02T03:00:00Z");
const STORED = {
  at: "2026-11-02T03:00:00.000Z",
  bannerFrom: "2026-11-01T03:00:00.000Z",
  lobbyCloseAt: "2026-11-02T02:05:00.000Z",
  note: "S1 launch",
};
const W = parseMaintenanceWindow(STORED)!;
const MIN = 60_000;

describe("parseMaintenanceWindow", () => {
  test("the value maintenance.sh stores", () => {
    assert.deepEqual(W, { at: AT, bannerFrom: AT - 24 * 60 * MIN, lobbyCloseAt: AT - 55 * MIN, note: "S1 launch" });
    assert.equal(parseMaintenanceWindow({ ...STORED, note: null })?.note, null);
  });
  test("missing or malformed values never close the lobby", () => {
    for (const bad of [null, undefined, 1, "x", [], {}, { ...STORED, at: "soon" }, { ...STORED, lobbyCloseAt: undefined }]) {
      assert.equal(parseMaintenanceWindow(bad), null, JSON.stringify(bad));
    }
    // Out of order: the lobby would close after the switch.
    assert.equal(parseMaintenanceWindow({ ...STORED, lobbyCloseAt: "2026-11-02T03:30:00Z" }), null);
  });
});

describe("phases", () => {
  test("none → announced → closing → deploying (until cancel)", () => {
    assert.equal(maintenancePhase(null, AT), "none");
    assert.equal(maintenancePhase(W, W.bannerFrom - 1), "none");
    assert.equal(maintenancePhase(W, W.bannerFrom), "announced");
    assert.equal(maintenancePhase(W, W.lobbyCloseAt - 1), "announced");
    assert.equal(maintenancePhase(W, W.lobbyCloseAt), "closing");
    assert.equal(maintenancePhase(W, AT - 1), "closing");
    assert.equal(maintenancePhase(W, AT), "deploying");
    assert.equal(maintenancePhase(W, AT + 3 * 60 * MIN), "deploying");
    assert.deepEqual(["none", "announced", "closing", "deploying"].map((p) => lobbyClosed(p as never)), [false, false, true, true]);
  });
  test("the public DTO says nothing before the banner and never carries the note", () => {
    assert.deepEqual(maintenanceDto(W, W.bannerFrom - 1), { phase: "none", serverTime: W.bannerFrom - 1 });
    const d = maintenanceDto(W, W.lobbyCloseAt);
    assert.deepEqual(d, { phase: "closing", at: AT, bannerFrom: W.bannerFrom, lobbyCloseAt: W.lobbyCloseAt, serverTime: W.lobbyCloseAt });
    assert.equal("note" in d, false);
  });
  test("banner text per phase, times through the viewer's formatter", () => {
    const fmt = (ms: number) => new Date(ms).toISOString().slice(11, 16);
    const d = maintenanceDto(W, W.bannerFrom);
    assert.equal(maintenanceBannerText(d, W.bannerFrom, fmt), "Update at 03:00: new drops close at 02:05, raids on the map play out.");
    assert.equal(maintenanceBannerText(d, W.lobbyCloseAt, fmt), "Update at 03:00: new drops are closed. Raids on the map play out.");
    assert.equal(maintenanceBannerText(d, AT, fmt), "The world is updating. Drops reopen soon.");
    assert.equal(maintenanceBannerText(d, W.bannerFrom - 1, fmt), null);
    assert.equal(maintenanceBannerText(maintenanceDto(null, AT), AT, fmt), null);
    assert.equal(maintenanceBannerText(null, AT, fmt), null);
  });
  test("banner clock: the time alone on the viewer's day, with the weekday on another (the banner shows 24 h ahead)", () => {
    // Local wall times (the viewer's zone, whatever the test machine's is): Mon 19 Oct 2026 07:00 looking at Tue 06:00.
    const now = new Date(2026, 9, 19, 7, 0).getTime();
    assert.equal(bannerClock(new Date(2026, 9, 19, 23, 5).getTime(), now, "en-GB"), "23:05");
    assert.equal(bannerClock(new Date(2026, 9, 20, 6, 0).getTime(), now, "en-GB"), "Tue 06:00");
    assert.equal(bannerClock(new Date(2026, 9, 20, 5, 5).getTime(), now, "en-GB"), "Tue 05:05");
    const d = maintenanceDto(W, W.bannerFrom);
    const text = maintenanceBannerText(
      { ...d, at: new Date(2026, 9, 20, 6, 0).getTime(), lobbyCloseAt: new Date(2026, 9, 20, 5, 5).getTime(), bannerFrom: now },
      now,
      (ms) => bannerClock(ms, now, "en-GB"),
    );
    assert.equal(text, "Update at Tue 06:00: new drops close at Tue 05:05, raids on the map play out.");
  });
});

type R = { ok: true; body: { rejoin: boolean } } | { ok: false; status: number; body: { error: string } };

function harness(answer: (rejoinOnly: boolean) => R, admin = false) {
  const calls: boolean[] = [];
  let adminAsked = 0;
  return {
    calls,
    adminAsked: () => adminAsked,
    gate: (window: MaintenanceWindow | null, now: number, rejoinOnly = false) =>
      gateWorldJoin<R>({
        window,
        now,
        serverTime: now + 7,
        rejoinOnly,
        isAdmin: async () => {
          adminAsked++;
          return admin;
        },
        join: async (r) => {
          calls.push(r);
          return answer(r);
        },
      }),
  };
}
const fresh = (r: boolean): R => (r ? { ok: false, status: 409, body: { error: "not_on_map" } } : { ok: true, body: { rejoin: false } });

describe("gateWorldJoin (POST /api/world/join)", () => {
  test("no window, before the lobby closes: the join as asked, no admin lookup", async () => {
    for (const [w, now] of [[null, AT], [W, W.lobbyCloseAt - 1]] as const) {
      const h = harness(fresh);
      assert.deepEqual(await h.gate(w, now), { ok: true, body: { rejoin: false } });
      assert.deepEqual(h.calls, [false]);
      assert.equal(h.adminAsked(), 0);
    }
  });
  test("lobby closed: a fresh drop is refused with 503 maintenance and nothing is locked", async () => {
    for (const now of [W.lobbyCloseAt, AT + MIN]) {
      const h = harness(fresh);
      const r = await h.gate(W, now);
      assert.deepEqual(h.calls, [true], "only a rejoin-only join ran (no loadout lock)");
      assert.equal(r.ok, false);
      assert.equal((r as { status: number }).status, 503);
      const body = (r as { body: { error: string; message: string; serverTime: number; maintenanceAt: number } }).body;
      assert.equal(body.error, "maintenance");
      assert.equal(body.serverTime, now + 7);
      assert.equal(body.maintenanceAt, AT);
      assert.match(body.message, now < AT ? /New drops are closed/ : /The world is updating/);
      assert.doesNotMatch(body.message, /\d/);
    }
  });
  test("lobby closed: a raider on the map still rejoins", async () => {
    const h = harness((r) => (r ? { ok: true, body: { rejoin: true } } : { ok: true, body: { rejoin: false } }));
    assert.deepEqual(await h.gate(W, W.lobbyCloseAt), { ok: true, body: { rejoin: true } });
    assert.deepEqual(h.calls, [true]);
  });
  test("lobby closed: other refusals pass through; a client rejoin keeps not_on_map", async () => {
    const inRaid = harness(() => ({ ok: false, status: 409, body: { error: "in_raid" } }));
    assert.deepEqual(await inRaid.gate(W, W.lobbyCloseAt), { ok: false, status: 409, body: { error: "in_raid" } });
    const reconnect = harness(fresh);
    assert.deepEqual(await reconnect.gate(W, W.lobbyCloseAt, true), { ok: false, status: 409, body: { error: "not_on_map" } });
  });
  test("lobby closed: admins drop in as usual (the smoke test before cancel)", async () => {
    const h = harness(fresh, true);
    assert.deepEqual(await h.gate(W, AT + MIN), { ok: true, body: { rejoin: false } });
    assert.deepEqual(h.calls, [false]);
    assert.equal(h.adminAsked(), 1);
  });
});

describe("readMaintenanceWindow", () => {
  beforeEach(() => resetMaintenanceCache());
  const fakeDb = (rows: { value: unknown }[]) => {
    let n = 0;
    return {
      reads: () => n,
      db: {
        execute: async () => {
          n++;
          return { rows };
        },
      } as never,
    };
  };
  test("reads the key, caches it for 5 s", async () => {
    const f = fakeDb([{ value: STORED }]);
    assert.deepEqual(await readMaintenanceWindow(f.db, 1_000), W);
    assert.deepEqual(await readMaintenanceWindow(f.db, 5_999), W);
    assert.equal(f.reads(), 1);
    await readMaintenanceWindow(f.db, 6_000);
    assert.equal(f.reads(), 2);
  });
  test("no row or a malformed row: no window", async () => {
    assert.equal(await readMaintenanceWindow(fakeDb([]).db, 1), null);
    resetMaintenanceCache();
    assert.equal(await readMaintenanceWindow(fakeDb([{ value: { at: "x" } }]).db, 1), null);
  });
});
