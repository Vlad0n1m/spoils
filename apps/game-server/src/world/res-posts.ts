/**
 * The host's queue of resource posts (WP-10, HW §9.12 «Web недоступен при выдаче: хост буферизует посты до 10 мин»):
 * every mint, state and summary of the rooms' events goes through here. One lane per event (the body's `eventId`):
 * inside a lane the posts go in order, one at a time — a summary never overtakes the mints before it (W counts the book
 * at DONE); lanes never wait for each other, so one event whose post keeps failing (a 5xx on its row, a timeout) does not
 * hold back the mints and summaries of every other room on the host. A failed post waits for the next flush (the event
 * runner flushes on every assignment poll, and every post schedules one); a post older than RES_PLAN.HOST_BUFFER_MS or
 * refused (4xx) is dropped with a log line — the units of a mint that never landed get their rows from the hop or the
 * exit that carries them (lib/world/resource-events.ts insertMissing), an event whose summary never landed is voided by
 * W's sweep.
 */
import { RES_PLAN } from "@extract/shared";
import { postResource, type ResPost } from "../net/web-api.js";

export interface ResPostQueueDeps {
  now(): number;
  send(p: ResPost): Promise<"ok" | "rejected" | "failed" | "skipped">;
}

interface Lane {
  q: Array<{ p: ResPost; at: number }>;
  busy: boolean;
}

/** The lane of a post: its event (every resource post names one); a body without one gets a lane of its path. */
export function resPostLane(p: ResPost): string {
  const ev = (p.body as { eventId?: unknown } | null)?.eventId;
  return typeof ev === "string" && ev.length > 0 ? ev : p.path;
}

export class ResPostQueue {
  private readonly lanes = new Map<string, Lane>();
  /** Posts dropped (too old or refused): logs and tests. */
  dropped = 0;
  sent = 0;

  constructor(private readonly deps: ResPostQueueDeps = { now: Date.now, send: (p) => postResource(p) }) {}

  /** Posts waiting, over every lane. */
  get size(): number {
    let n = 0;
    for (const l of this.lanes.values()) n += l.q.length;
    return n;
  }

  /** Lanes with posts waiting (tests, logs). */
  get laneCount(): number {
    return this.lanes.size;
  }

  push(p: ResPost): void {
    const key = resPostLane(p);
    let lane = this.lanes.get(key);
    if (!lane) this.lanes.set(key, (lane = { q: [], busy: false }));
    lane.q.push({ p, at: this.deps.now() });
    void this.flushLane(key, lane);
  }

  /** Sends what waits in every lane, each in its order until one of its posts fails; lanes go side by side. */
  async flush(): Promise<void> {
    await Promise.all([...this.lanes].map(([key, lane]) => this.flushLane(key, lane)));
  }

  private async flushLane(key: string, lane: Lane): Promise<void> {
    if (lane.busy) return;
    lane.busy = true;
    try {
      while (lane.q.length > 0) {
        const head = lane.q[0]!;
        if (this.deps.now() - head.at > RES_PLAN.HOST_BUFFER_MS) {
          lane.q.shift();
          this.dropped++;
          console.error(`[res-posts] ${head.p.path} (${key}) older than the host buffer: dropped`);
          continue;
        }
        const r = await this.deps.send(head.p);
        if (r === "failed") return;
        lane.q.shift();
        if (r === "rejected") this.dropped++;
        else this.sent++;
      }
    } finally {
      lane.busy = false;
      if (lane.q.length === 0 && this.lanes.get(key) === lane) this.lanes.delete(key);
    }
  }
}

/** The process' queue (the event runner hands it to every room it runs an event in). */
export const resPosts = new ResPostQueue();
