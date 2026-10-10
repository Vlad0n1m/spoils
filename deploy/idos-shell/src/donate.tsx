/**
 * Owner-only page (`?donate=1`): fund the Title's players' reward pool (`UsersWithdrawable`) with
 * SPOILS from the owner's own Solana wallet (knowledge/iDos/Раздача SPOILS из reward pool.md, path A).
 *
 * Two steps, as in @idosgames/wallet 0.6.4's SolanaWalletPanel deposit, except the report:
 *   1. on-chain: `createPlatformPoolAdapter(...).depositSpl(...)` sends the platform pool's
 *      deposit_spl transfer, signed by an injected browser wallet (Phantom / Solflare / Backpack;
 *      the Title has no WalletConnect project id, so no Reown AppKit modal). The wallet package's
 *      react/solana entry still imports Reown at its top, which is why this module is lazy-loaded
 *      by main.tsx only for ?donate=1;
 *   2. report: `client.blockchain.donateToUsersPool(networkID, txHash)`, NOT depositToken — a hash
 *      can be reported only once, and a deposit would credit the sender personally.
 * If the report fails the hash is kept (also in localStorage) and only the report is retried; the
 * transfer is never sent again for it.
 *
 * Works only when the page is opened directly at https://<titleid>.idos.games: inside the
 * idosgames.com frame the wallet refuses (WALLET_USE_SITE_PANEL), so main.tsx stops earlier there.
 */
import { Buffer } from "buffer";
import { StrictMode, useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { BlockchainOperationCategory, type BlockchainNetworkDefinition, type IDosGamesClient } from "@idosgames/core";
import { createPlatformPoolAdapter, solanaDevnet } from "@idosgames/wallet/react/solana";
import { Connection, PublicKey, type Transaction } from "@solana/web3.js";
import { parseUnits } from "viem";
import { API_URL } from "./api";

const g = globalThis as { Buffer?: typeof Buffer };
if (!g.Buffer) g.Buffer = Buffer;

/** SPOILS on Solana mainnet (iDos token of Title 8YECHSD4), 6 decimals. */
const SPOILS_MINT = "2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos";
const DEVNET_CHAIN_ID = 103;
const PENDING_KEY = "spoils:donate:unreported";

/** The injected Solana provider API shared by Phantom, Solflare and Backpack. */
interface InjectedSolana {
  publicKey?: { toString(): string } | null;
  connect(): Promise<unknown>;
  disconnect?(): Promise<void>;
  signTransaction(tx: Transaction): Promise<Transaction>;
}

interface WalletChoice {
  name: string;
  provider: InjectedSolana;
}

function detectWallets(): WalletChoice[] {
  const w = window as {
    phantom?: { solana?: InjectedSolana };
    solflare?: InjectedSolana;
    backpack?: InjectedSolana;
  };
  const out: WalletChoice[] = [];
  if (w.phantom?.solana) out.push({ name: "Phantom", provider: w.phantom.solana });
  if (w.solflare) out.push({ name: "Solflare", provider: w.solflare });
  if (w.backpack) out.push({ name: "Backpack", provider: w.backpack });
  return out;
}

type Category =(typeof BlockchainOperationCategory)[keyof typeof BlockchainOperationCategory];

interface Setup {
  networkID: string;
  network: BlockchainNetworkDefinition;
  currencyID: string;
  mint: string;
  devnet: boolean;
}

interface Pending {
  txHash: string;
  networkID: string;
  amount: string;
  devnet: boolean;
}

function loadPending(): Pending[] {
  try {
    const v = JSON.parse(localStorage.getItem(PENDING_KEY) ?? "[]") as Pending[];
    return Array.isArray(v) ? v.filter((p) => typeof p?.txHash === "string") : [];
  } catch {
    return [];
  }
}

function savePending(list: Pending[]): void {
  try {
    if (list.length) localStorage.setItem(PENDING_KEY, JSON.stringify(list));
    else localStorage.removeItem(PENDING_KEY);
  } catch {
    /* private mode: the hash stays on screen only */
  }
}

/**
 * Mainnet goes through our proxy (apps/web app/api/idos/solana-rpc): the public RPC answers 403
 * "Access forbidden" to browser origins. Devnet (ChainID 103) keeps the public RPC.
 */
function rpcUrl(devnet: boolean): string {
  return devnet ? solanaDevnet.rpcUrls.default.http[0]! : `${API_URL}/api/idos/solana-rpc`;
}

function solscan(tx: string, devnet: boolean): string {
  return `https://solscan.io/tx/${tx}${devnet ? "?cluster=devnet" : ""}`;
}

function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

const css = `
.dn { min-height: 100dvh; display: grid; place-items: start center; padding: 24px 16px; box-sizing: border-box; }
.dn-box { width: 100%; max-width: 460px; }
.dn h1 { font-size: 24px; color: #ccff00; margin: 0 0 12px; letter-spacing: .03em; }
.dn p, .dn li { color: rgba(255,255,255,.8); line-height: 1.45; font-size: 15px; }
.dn .warn { border: 2px solid #f59e0b; background: rgba(245,158,11,.12); color: #fde68a; border-radius: 12px; padding: 12px; margin: 12px 0; font-size: 14px; }
.dn .ok { border: 2px solid #84cc16; background: rgba(132,204,22,.12); border-radius: 12px; padding: 12px; margin: 12px 0; word-break: break-all; }
.dn .bad { border: 2px solid #f43f5e; background: rgba(244,63,94,.12); border-radius: 12px; padding: 12px; margin: 12px 0; word-break: break-all; color: #fecdd3; }
.dn label { display: block; font-size: 13px; color: rgba(255,255,255,.6); margin: 12px 0 4px; }
.dn input, .dn select { width: 100%; box-sizing: border-box; min-height: 48px; border-radius: 12px; border: 2px solid rgba(255,255,255,.3); background: #111; color: #fff; font-size: 18px; padding: 0 12px; }
.dn button { display: block; width: 100%; min-height: 48px; margin: 10px 0; border: 3px solid #000; border-radius: 14px; font-size: 16px; font-weight: 700; cursor: pointer; background: #ccff00; color: #000; }
.dn button.ghost { background: transparent; color: #fff; border-color: rgba(255,255,255,.4); }
.dn button:disabled { opacity: .5; cursor: default; }
.dn a { color: #ccff00; }
.dn .meta { font-size: 13px; color: rgba(255,255,255,.55); word-break: break-all; }
`;

function DonatePage({ client, titleID }: { client: IDosGamesClient; titleID: string }) {
  const [setup, setSetup] = useState<Setup | null>(null);
  const [setupError, setSetupError] = useState("");

  useEffect(() => {
    let live = true;
    void (async () => {
      // Fresh, not cached: the pool address comes from the platform registry (core 0.21.3 note).
      const r = await client.blockchain.getDefinitions({ forceRefresh: true });
      if (!live) return;
      if (!r.ok) return setSetupError(`Could not load the Title's blockchain settings: ${errText(r.error)}`);
      const nets = r.data.Blockchain?.Networks ?? {};
      const entry = Object.entries(nets).find(([, n]) => n?.Type === "Solana");
      if (!entry) return setSetupError("The Title has no Solana network configured.");
      const [networkID, network] = entry;
      if (!network.RewardPoolAddress) return setSetupError("The Solana network has no reward pool program (RewardPoolAddress).");
      let currencyID = "";
      let mint = "";
      for (const [id, c] of Object.entries(r.data.CryptoCurrencies ?? {})) {
        const b = c?.Networks?.find((n) => n.NetworkID === (network.NetworkID ?? networkID) || n.NetworkID === networkID);
        if (b?.ContractAddress === SPOILS_MINT) {
          currencyID = c.CurrencyID ?? id;
          mint = b.ContractAddress;
        }
      }
      if (!mint) return setSetupError(`No crypto currency of this Title is bound to the SPOILS mint ${SPOILS_MINT} on "${networkID}".`);
      const devnet = network.ChainID === DEVNET_CHAIN_ID;
      setSetup({ networkID: network.NetworkID ?? networkID, network, currencyID, mint, devnet });
    })();
    return () => {
      live = false;
    };
  }, [client]);

  const userID = client.auth.context?.userID ?? "";
  const platformLinked = !!client.auth.context?.platformUserID;

  return (
    <div className="dn">
      <style>{css}</style>
      <div className="dn-box">
        <h1>Fund the players' reward pool</h1>
        <p className="meta">
          Title {titleID} · iDos account {userID || "?"}
          {platformLinked ? " (idosgames.com)" : " (not an idosgames.com account)"}
        </p>
        <div className="warn">
          <b>This is a donation.</b> The SPOILS you send go to the Title's players' reward pool
          (UsersWithdrawable), which pays out quest rewards to players. Nothing is credited to your
          own balance, and the transfer cannot be undone or withdrawn back by you.
        </div>
        {setupError ? <div className="bad">{setupError}</div> : null}
        {!setup && !setupError ? <p>Loading the Title's blockchain settings…</p> : null}
        {setup ?<DonateForm client={client} setup={setup} /> : null}
        <button
          className="ghost"
          onClick={() => {
            client.auth.logout();
            window.location.reload();
          }}
        >
          Sign out of iDos
        </button>
      </div>
    </div>
  );
}

function DonateForm({ client, setup }: { client: IDosGamesClient; setup: Setup }) {
  const [wallets] = useState<WalletChoice[]>(() => detectWallets());
  const [wallet, setWallet] = useState<WalletChoice | null>(null);
  const [owner, setOwner] = useState<string | null>(null);
  const walletProvider = wallet?.provider ?? null;

  const connectWallet = async (choice: WalletChoice) => {
    setError("");
    try {
      const res = (await choice.provider.connect()) as { publicKey?: { toString(): string } } | undefined;
      const key = (res && typeof res === "object" ? res.publicKey : null) ?? choice.provider.publicKey;
      if (!key) return setError(`${choice.name} did not return an address.`);
      setWallet(choice);
      setOwner(key.toString());
    } catch (e) {
      setError(`${choice.name}: ${errText(e)}`);
    }
  };
  const disconnectWallet = () => {
    void wallet?.provider.disconnect?.().catch(() => {});
    setWallet(null);
    setOwner(null);
  };

  const [amount, setAmount] = useState("");
  const [category, setCategory] = useState<Category>(BlockchainOperationCategory.CommunityReward);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ txHash: string; amountNative: string; target: string } | null>(null);
  const [pending, setPending] = useState<Pending[]>(() => loadPending());

  const connection = useMemo(() => new Connection(rpcUrl(setup.devnet), "confirmed"), [setup.devnet]);

  const addPending = useCallback((p: Pending) => {
    setPending((prev) => {
      const next = [...prev.filter((x) => x.txHash !== p.txHash), p];
      savePending(next);
      return next;
    });
  }, []);
  const dropPending = useCallback((txHash: string) => {
    setPending((prev) => {
      const next = prev.filter((x) => x.txHash !== txHash);
      savePending(next);
      return next;
    });
  }, []);

  /** Step 2 only: report an already-sent transfer as a donation. Safe to repeat. */
  const report = useCallback(
    async (p: Pending): Promise<boolean> => {
      setStatus("Reporting the transfer to iDos…");
      const r = await client.blockchain.donateToUsersPool(p.networkID, p.txHash);
      setStatus("");
      if (!r.ok) {
        setError(`The transfer was sent, but reporting it to iDos failed: ${errText(r.error)}. Use "Retry report" — do not send it again.`);
        return false;
      }
      dropPending(p.txHash);
      setError("");
      setDone({ txHash: p.txHash, amountNative: r.data.AmountNative ?? "?", target: r.data.Target ?? "?" });
      return true;
    },
    [client, dropPending],
  );

  const donate = async () => {
    setError("");
    setDone(null);
    if (!owner || !walletProvider) return setError("Connect your Solana wallet first.");
    if (!client.auth.context?.userID) return setError("Not signed in to iDos.");
    if (busy) return;
    setBusy(true);
    try {
      setStatus("Reading the token from the network…");
      let decimals: number;
      try {
        decimals = (await connection.getTokenSupply(new PublicKey(setup.mint))).value.decimals;
      } catch {
        return setError("Could not read the token from the network. Try again.");
      }
      let amountRaw: bigint;
      try {
        amountRaw = parseUnits(amount.trim(), decimals);
      } catch {
        return setError("Invalid amount.");
      }
      if (amountRaw <= 0n) return setError("Amount must be positive.");
      if (!window.confirm(`Donate ${amount.trim()} SPOILS from ${owner} to the players' reward pool? Nothing is credited to you.`)) return;

      setStatus("Confirm the transfer in your wallet…");
      const adapter = createPlatformPoolAdapter({
        connection,
        owner,
        programId: setup.network.RewardPoolAddress ?? "",
        signTransaction: (tx) => walletProvider.signTransaction(tx),
      });
      let txHash: string;
      try {
        txHash = await adapter.depositSpl({
          mint: setup.mint,
          amountRaw,
          userID: client.auth.context.userID,
          titleID: client.titleID,
          category,
        });
      } catch (e) {
        return setError(`The transfer was not sent: ${errText(e)}`);
      }
      const p: Pending = { txHash, networkID: setup.networkID, amount: amount.trim(), devnet: setup.devnet };
      // Kept until iDos accepts the report: a reload must not lose an unreported transfer.
      addPending(p);
      if (await report(p)) setAmount("");
    } finally {
      setStatus("");
      setBusy(false);
    }
  };

  const retry = async (p: Pending) => {
    if (busy) return;
    setBusy(true);
    setDone(null);
    try {
      await report(p);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <p className="meta">
        Network {setup.networkID}
        {setup.devnet ? " (devnet)" : ""} · currency {setup.currencyID} · mint {setup.mint} · pool program{" "}
        {setup.network.RewardPoolAddress}
      </p>

      {pending.map((p) => (
        <div className="bad" key={p.txHash}>
          Unreported transfer of {p.amount} SPOILS:{" "}
          <a href={solscan(p.txHash, p.devnet)} target="_blank" rel="noreferrer">
            {p.txHash}
          </a>
          <button disabled={busy} onClick={() => void retry(p)}>
            Retry report
          </button>
        </div>
      ))}

      {owner ? (
        <>
          <p className="meta">
            {wallet?.name} wallet {owner}
          </p>
          <button className="ghost" disabled={busy} onClick={disconnectWallet}>
            Disconnect wallet
          </button>
        </>
      ) : wallets.length ? (
        wallets.map((w) => (
          <button key={w.name} disabled={busy} onClick={() => void connectWallet(w)}>
            Connect {w.name}
          </button>
        ))
      ) : (
        <div className="bad">
          No Solana wallet found — install{" "}
          <a href="https://phantom.com/download" target="_blank" rel="noreferrer">
            Phantom
          </a>
          , then reload this page.
        </div>
      )}

      <label htmlFor="dn-amount">Amount (SPOILS)</label>
      <input
        id="dn-amount"
        inputMode="decimal"
        autoComplete="off"
        placeholder="0"
        value={amount}
        disabled={busy}
        onChange={(e) => setAmount(e.target.value.replace(",", "."))}
      />
      <label htmlFor="dn-cat">Category (on-chain)</label>
      <select id="dn-cat" value={category} disabled={busy} onChange={(e) => setCategory(e.target.value as Category)}>
        <option value={BlockchainOperationCategory.CommunityReward}>community_reward</option>
        <option value={BlockchainOperationCategory.GameTopUp}>game_topup (default)</option>
      </select>
      <button disabled={busy || !owner || !amount.trim()} onClick={() => void donate()}>
        Donate to players' reward pool
      </button>

      {status ? <p>{status}</p> : null}
      {error ? <div className="bad">{error}</div> : null}
      {done ? (
        <div className="ok">
          Donated. iDos read <b>{done.amountNative}</b> (native units) into {done.target}.
          <br />
          Tx:{" "}
          <a href={solscan(done.txHash, setup.devnet)} target="_blank" rel="noreferrer">
            {done.txHash}
          </a>
        </div>
      ) : null}
    </>
  );
}

export function mountDonate(root: HTMLElement, client: IDosGamesClient, titleID: string): void {
  root.replaceChildren();
  root.removeAttribute("style");
  root.className = "";
  createRoot(root).render(
    <StrictMode>
      <DonatePage client={client} titleID={titleID} />
    </StrictMode>,
  );
}
