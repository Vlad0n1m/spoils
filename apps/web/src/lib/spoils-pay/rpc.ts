/**
 * Minimal mainnet JSON-RPC client of the payment rails (plain fetch, like lib/seeker/skr.ts), so tests
 * replace it with fixtures. Read calls use `confirmed` commitment.
 */

export class PayRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayRpcError";
  }
}

export interface SignatureStatus {
  err: unknown;
  confirmationStatus: string | null;
}

export interface PayRpc {
  /** getTransaction (jsonParsed, confirmed, v0 allowed); null when the cluster does not know it (yet). */
  getTransaction(signature: string): Promise<unknown | null>;
  /** sendTransaction of a signed transaction (base64); returns the signature. */
  sendTransaction(b64: string, opts?: { skipPreflight?: boolean }): Promise<string>;
  getSignatureStatus(signature: string): Promise<SignatureStatus | null>;
  getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  getBlockHeight(): Promise<number>;
  /** Base units of `mint` that `owner` holds over all its token accounts. */
  getTokenBalance(owner: string, mint: string): Promise<bigint>;
  /** Lamports. */
  getSolBalance(owner: string): Promise<number>;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);

type RpcCall = <T = unknown>(method: string, params: unknown[]) => Promise<T>;

function rpcCaller(url: string, opts: { fetchImpl?: typeof fetch; timeoutMs?: number }): RpcCall {
  let id = 0;
  return async function call<T = unknown>(method: string, params: unknown[]): Promise<T> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 10_000);
    try {
      const res = await (opts.fetchImpl ?? fetch)(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
        signal: ctl.signal,
        cache: "no-store",
      });
      if (!res.ok) throw new PayRpcError(`${method}: HTTP ${res.status}`);
      const body = obj(await res.json());
      if (!body) throw new PayRpcError(`${method}: malformed body`);
      const err = obj(body.error);
      if (err) throw new PayRpcError(`${method}: ${String(err.message ?? err.code ?? "error")}`.slice(0, 300));
      return body.result as T;
    } catch (e) {
      if (e instanceof PayRpcError) throw e;
      throw new PayRpcError(`${method}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createPayRpc(url: string, opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): PayRpc {
  const call = rpcCaller(url, opts);
  return {
    getTransaction: (signature) =>
      call("getTransaction", [signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]),
    sendTransaction: (b64, o) =>
      call<string>("sendTransaction", [b64, { encoding: "base64", skipPreflight: o?.skipPreflight ?? false, preflightCommitment: "confirmed", maxRetries: 3 }]),
    async getSignatureStatus(signature) {
      const r = obj(await call("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]));
      const v = Array.isArray(r?.value) ? obj(r!.value[0]) : null;
      return v ? { err: v.err ?? null, confirmationStatus: typeof v.confirmationStatus === "string" ? v.confirmationStatus : null } : null;
    },
    async getLatestBlockhash() {
      const r = obj(obj(await call("getLatestBlockhash", [{ commitment: "confirmed" }]))?.value);
      if (!r || typeof r.blockhash !== "string") throw new PayRpcError("getLatestBlockhash: no blockhash");
      return { blockhash: r.blockhash, lastValidBlockHeight: Number(r.lastValidBlockHeight) };
    },
    getBlockHeight: async () => Number(await call("getBlockHeight", [{ commitment: "confirmed" }])),
    async getTokenBalance(owner, mint) {
      const r = obj(await call("getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]));
      if (!Array.isArray(r?.value)) throw new PayRpcError("getTokenAccountsByOwner: no value");
      let total = 0n;
      for (const e of r!.value as unknown[]) {
        const info = obj(obj(obj(obj(obj(e)?.account)?.data)?.parsed)?.info);
        if (!info || info.mint !== mint || info.owner !== owner) continue;
        const amount = obj(info.tokenAmount)?.amount;
        if (typeof amount === "string" && /^\d{1,30}$/.test(amount)) total += BigInt(amount);
      }
      return total;
    },
    async getSolBalance(owner) {
      const r = obj(await call("getBalance", [owner, { commitment: "confirmed" }]));
      return Number(r?.value ?? 0);
    },
  };
}

/** One signature of an address (getSignaturesForAddress), newest first. */
export interface SignatureInfo {
  signature: string;
  slot: number;
  err: unknown;
  blockTime: number | null;
}

/**
 * The reads the integrity cron uses to find the funding root of a linked wallet (lib/integrity/roots.ts):
 * an address's signatures, page by page backwards, and a transaction (jsonParsed).
 */
export interface RootRpc {
  getSignaturesForAddress(address: string, opts?: { before?: string; limit?: number }): Promise<SignatureInfo[]>;
  getTransaction(signature: string): Promise<unknown | null>;
}

export function createRootRpc(url: string, opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): RootRpc {
  const call = rpcCaller(url, opts);
  return {
    async getSignaturesForAddress(address, o) {
      const r = await call<unknown>("getSignaturesForAddress", [
        address,
        { limit: Math.max(1, Math.min(1000, o?.limit ?? 1000)), commitment: "confirmed", ...(o?.before ? { before: o.before } : {}) },
      ]);
      if (!Array.isArray(r)) throw new PayRpcError("getSignaturesForAddress: no list");
      return r
        .map((e) => obj(e))
        .filter((e): e is Obj => !!e && typeof e.signature === "string")
        .map((e) => ({
          signature: e.signature as string,
          slot: Number(e.slot ?? 0),
          err: e.err ?? null,
          blockTime: typeof e.blockTime === "number" ? e.blockTime : null,
        }));
    },
    getTransaction: (signature) =>
      call("getTransaction", [signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]),
  };
}
