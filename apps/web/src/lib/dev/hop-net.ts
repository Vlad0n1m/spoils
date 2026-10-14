/**
 * WP-6 hop prototype (hop-proto.ts): the stand-in network of scripts/bench/server.mjs (/mock/delay,
 * /mock/ws) — real timers and sockets, delays chosen by the runner. No DOM and no Pixi here, so the bench
 * tests run it in Node against the bench server (scripts/bench/hop-net.test.mjs, pnpm test:infra).
 */

export interface HopNet {
  /** Client ↔ server round trip. */
  rttMs: number;
  /** A → W hop/commit transaction (server side). */
  commitMs: number;
  /** B.onAuth → W hop/arrive (server side). */
  arriveMs: number;
  /** JOIN + full state of B (SCALING.md: handshake 2.2 KB + state 2.9 KB on the Steppe). */
  stateBytes: number;
}

/** Without a base (the dev page) every step is instant. */
export class MockNet {
  /**
   * @param timeoutMs how long a join waits for the state: a socket that closes or goes silent without it
   *   is an error of that hop, not a run that hangs (a device run is left alone for half an hour).
   */
  constructor(
    readonly base: string | null,
    readonly net: HopNet,
    readonly timeoutMs = 30_000,
  ) {}

  delay(ms: number): Promise<void> {
    if (this.base === null) return Promise.resolve();
    return fetch(`${this.base}/mock/delay?ms=${Math.round(ms)}&r=${Math.random()}`, { cache: "no-store" }).then(() => undefined);
  }

  /** TRANSIT: A's commit at W, then the message travels to the client. */
  transit(): Promise<void> {
    return this.delay(this.net.commitMs + this.net.rttMs / 2);
  }

  /** joinById on B: matchmake (onAuth → arrive), a new TLS WebSocket, JOIN + state. Resolves with the state's length. */
  async join(): Promise<number> {
    if (this.base === null) return 0;
    await this.delay(this.net.rttMs + this.net.arriveMs);
    const ws = new WebSocket(`${this.base.replace(/^http/, "ws")}/mock/ws?delay=${Math.round(3 * this.net.rttMs)}&bytes=${this.net.stateBytes}`);
    try {
      return await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`mock ws: no state in ${this.timeoutMs} ms`)), this.timeoutMs);
        const settle = (f: () => void) => {
          clearTimeout(timer);
          f();
        };
        ws.onmessage = (e) => {
          const s = String(e.data);
          try {
            JSON.parse(s);
          } catch {
            return settle(() => reject(new Error("mock ws: the state is not JSON")));
          }
          settle(() => resolve(s.length));
        };
        ws.onerror = () => settle(() => reject(new Error("mock ws failed")));
        ws.onclose = (e) => settle(() => reject(new Error(`mock ws closed before the state (code ${e.code})`)));
      });
    } finally {
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
    }
  }
}
