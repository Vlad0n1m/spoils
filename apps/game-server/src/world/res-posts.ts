/**
 * The host's queue of resource posts (WP-10, HW §9.12 «Web недоступен при выдаче: хост буферизует посты до 10 мин»):
 * every mint, state and summary of the rooms' events goes through here, in order — a summary never overtakes the mints
 * before it (W counts the book at DONE). One post at a time; a failed one waits for the next flush (the event runner
 * flushes on every assignment poll, and every post schedules one); a post older than RES_PLAN.HOST_BUFFER_MS or
 * refused (4xx) is dropped with a log line — the units of a mint that never landed get their rows from the hop or the
 * exit that carries them (lib/world/resource-events.ts insertMissing).
 */
import { RES_PLAN } from "@extract/shared";
import { postResource, type ResPost } from "../net/web-api.js";

export interface ResPostQueueDeps {
  now(): number;
  send(p: ResPost): Promise<"ok" | "rejected" | "failed" | "skipped">;
}

export class ResPostQueue {
  private readonly q: Array<{ p: ResPost; at: number }> = [];
  private busy = false;
  /** Posts dropped (too old or refused): logs and tests. */
  dropped = 0;
  sent = 0;

  constructor(private readonly deps: ResPostQueueDeps = { now: Date.now, send: (p) => postResource(p) }) {}

  get size(): number {
    return this.q.length;
  }

  push(p: ResPost): void {
    this.q.push({ p, at: this.deps.now() });
    void this.flush();
  }

  /** Sends what waits, in order, until one fails. */
  async flush(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.q.length > 0) {
        const head = this.q[0]!;
        if (this.deps.now() - head.at > RES_PLAN.HOST_BUFFER_MS) {
          this.q.shift();
          this.dropped++;
          console.error(`[res-posts] ${head.p.path} older than the host buffer: dropped`);
          continue;
        }
        const r = await this.deps.send(head.p);
        if (r === "failed") return;
        this.q.shift();
        if (r === "rejected") this.dropped++;
        else this.sent++;
      }
    } finally {
      this.busy = false;
    }
  }
}

/** The process' queue (the event runner hands it to every room it runs an event in). */
export const resPosts = new ResPostQueue();
