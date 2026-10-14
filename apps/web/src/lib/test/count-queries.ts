/**
 * Test-only: the SQL statements a call sends to Postgres. Every pg client's `query` (pool queries and the
 * statements of a transaction — `begin`, `commit` — alike) is recorded while `fn` runs, so a test can hold a
 * hot read to a query budget and check it writes nothing. Not for concurrent tests in one process.
 */
import pg from "pg";

export interface Counted<T> {
  out: T;
  /** The statements' text, in order. */
  queries: string[];
  /** Statements that write or open a transaction (insert, update, delete, begin, `for update` locks). */
  writes: string[];
}

const WRITE = /^\s*(insert|update|delete|begin)\b|\bfor\s+update\b/i;

export async function countQueries<T>(fn: () => Promise<T>): Promise<Counted<T>> {
  const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
  const orig = proto.query;
  const queries: string[] = [];
  proto.query = function (this: unknown, ...a: unknown[]) {
    const x = a[0];
    queries.push(typeof x === "string" ? x : String((x as { text?: unknown } | null)?.text ?? ""));
    return orig.apply(this, a);
  };
  try {
    const out = await fn();
    return { out, queries, writes: queries.filter((q) => WRITE.test(q)) };
  } finally {
    proto.query = orig;
  }
}
