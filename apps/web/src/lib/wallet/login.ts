/**
 * Wallet sign-in (Sign-In with Solana as an auth method; Vlad 21.10: Seeker players sign up and sign in
 * with the Seed Vault through the Mobile Wallet Adapter, desktop players with Phantom & co.).
 *
 *  1. issueLoginChallenge: a random nonce for whoever asks (no account needed), valid
 *     LOGIN_NONCE_TTL_MS, stored with the domain / URI / chain the message must carry (the domain only
 *     ever comes from SIWS_ALLOWED_HOSTS, lib/wallet/request.ts siwsContextFromRequest).
 *  2. The wallet signs the SIWS message with SIWS_LOGIN_STATEMENT (solana:signIn, or signMessage of
 *     buildSiwsMessage) — a different statement and a different nonce table than the wallet link, so a
 *     link proof never passes as a sign-in and back.
 *  3. walletSignIn: claims the nonce (single use, whatever the outcome: a replayed signature finds it
 *     used), verifies the proof (verify.ts), then
 *       - the wallet is linked to an account (users.wallet_pubkey, one account per wallet) → that account,
 *         or the end of its merged_into chain (lib/account/merged.ts) — "signed_in";
 *       - else a new account is made with the wallet linked — "created": a placeholder email at
 *         wallet.invalid and no usable password (the wallet is its login; it may add an email later,
 *         POST /api/account/email), a generated nickname (the guest's own when the session was a guest's)
 *         that it may change once within NICKNAME_PICK_MS (chooseWalletNickname), and a guest's newest
 *         extraction carried over exactly like the email sign-up (lib/account/guest-carry.ts).
 *     Two sign-ups of one wallet at once: the unique index decides, the loser signs in to the winner.
 *
 * Linking a wallet to an existing account stays POST /api/wallet/link; merging two accounts stays the link
 * code (lib/account/merge.ts). This never merges anything. Services take the database as a parameter
 * (tests use extract_test).
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { users, walletLoginNonces } from "../../db/schema";
import type { Db } from "../inventory/db";
import { resolveAccount } from "../account/merged";
import { carryGuestOnSignUp, type GuestCarryDto } from "../account/guest-carry";
import { nameAllowed } from "../chat/filter";
import { WALLET_ACCOUNT_EMAIL_DOMAIN } from "../edition";
import { NICKNAME_RE, generateGuestNickname } from "../guest-nickname";
import type { ChallengeContext } from "./link";
import { SIWS_LOGIN_STATEMENT, SIWS_NONCE_RE, SIWS_VERSION, type SiwsChallenge } from "./siws";
import { decodeSiwsBytes, verifyLinkProof, type LinkProof, type ProofError } from "./verify";

export const LOGIN_NONCE_TTL_MS = 10 * 60_000;
/** A wallet-made account may pick its own nickname once within this long after the sign-up. */
export const NICKNAME_PICK_MS = 24 * 60 * 60_000;
/** Issued nonces are deleted this long after they expire (used ones included). */
const NONCE_PRUNE_AFTER_MS = 60 * 60_000;

export type LoginError = ProofError | "nonce_used" | "nickname_unavailable" | "rate_limited";

export type WalletSignInResult =
  | { ok: true; status: "signed_in"; userId: string; nickname: string; address: string }
  | {
      ok: true;
      status: "created";
      userId: string;
      nickname: string;
      address: string;
      /** Until when the free nickname pick is open. */
      pickUntil: Date;
      carried: GuestCarryDto | null;
    }
  | { ok: false; error: LoginError };

export interface WalletSignInOpts {
  now?: Date;
  /** The session was a guest's: its id (guest carry-over on a sign-up) and nickname (the new account's, if free). */
  guest?: { id: string; nickname?: string | null } | null;
  /** users.deposit_address of a new account (unique, required by the table); the route passes lib/keypair. */
  depositOf: (userId: string) => string;
  /** Whether a new account may be made now (the route's sign-up throttle); a refusal reads `rate_limited`. */
  mayCreate?: () => boolean;
}

export async function issueLoginChallenge(
  db: Db,
  ctx: ChallengeContext,
  now = new Date(),
): Promise<SiwsChallenge> {
  await db.delete(walletLoginNonces).where(lt(walletLoginNonces.expiresAt, new Date(now.getTime() - NONCE_PRUNE_AFTER_MS)));
  const nonce = randomBytes(16).toString("hex");
  const expiresAt = new Date(now.getTime() + LOGIN_NONCE_TTL_MS);
  await db.insert(walletLoginNonces).values({
    nonce,
    domain: ctx.domain,
    uri: ctx.uri,
    chainId: ctx.chainId,
    issuedAt: now,
    expiresAt,
  });
  return {
    domain: ctx.domain,
    statement: SIWS_LOGIN_STATEMENT,
    uri: ctx.uri,
    version: SIWS_VERSION,
    chainId: ctx.chainId,
    nonce,
    issuedAt: now.toISOString(),
    expirationTime: expiresAt.toISOString(),
  };
}

/** Placeholder email of a wallet-made account: stable per wallet, never deliverable. */
export function walletAccountEmail(address: string): string {
  return `${createHash("sha256").update(`wallet:${address}`).digest("hex").slice(0, 32)}@${WALLET_ACCOUNT_EMAIL_DOMAIN}`;
}

async function nicknameFree(db: Db, nick: string): Promise<boolean> {
  const r = await db.execute(sql`select 1 from users where lower(nickname) = lower(${nick}) limit 1`);
  return r.rows.length === 0;
}

/** The account a wallet signs in to (after merges), or null when the wallet has none. */
async function accountOfWallet(db: Db, address: string): Promise<{ id: string; nickname: string } | null> {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.walletPubkey, address)).limit(1);
  return row ? resolveAccount(db, row.id) : null;
}

export async function walletSignIn(db: Db, proof: LinkProof, opts: WalletSignInOpts): Promise<WalletSignInResult> {
  const now = opts.now ?? new Date();
  const fields = decodeSiwsBytes(proof.message);
  if (!fields) return { ok: false, error: "bad_message" };
  const nonce = fields.nonce;
  if (!nonce || !SIWS_NONCE_RE.test(nonce)) return { ok: false, error: "wrong_nonce" };

  // Claim first: a nonce answers exactly one verify attempt, even a failing one (no replay, no retries
  // of a guessed signature against the same challenge).
  const [challenge] = await db
    .update(walletLoginNonces)
    .set({ usedAt: now })
    .where(and(eq(walletLoginNonces.nonce, nonce), isNull(walletLoginNonces.usedAt)))
    .returning();
  if (!challenge) {
    const [seen] = await db.select({ nonce: walletLoginNonces.nonce }).from(walletLoginNonces).where(eq(walletLoginNonces.nonce, nonce)).limit(1);
    return { ok: false, error: seen ? "nonce_used" : "wrong_nonce" };
  }
  const checked = verifyLinkProof(proof, challenge, now, SIWS_LOGIN_STATEMENT);
  if (!checked.ok) return checked;
  const address = proof.address;

  const existing = await accountOfWallet(db, address);
  if (existing) return { ok: true, status: "signed_in", userId: existing.id, nickname: existing.nickname, address };
  if (opts.mayCreate && !opts.mayCreate()) return { ok: false, error: "rate_limited" };

  const id = randomUUID();
  const depositAddress = opts.depositOf(id);
  const email = walletAccountEmail(address);
  // Not a bcrypt hash, so no password ever matches it: the email/password login can't open this account.
  const passwordHash = `!wallet:${randomBytes(16).toString("hex")}`;
  const pickUntil = new Date(now.getTime() + NICKNAME_PICK_MS);
  const guestNick = opts.guest?.nickname && NICKNAME_RE.test(opts.guest.nickname) ? opts.guest.nickname : null;

  for (let attempt = 0; attempt < 8; attempt++) {
    const nick = attempt === 0 && guestNick ? guestNick : generateGuestNickname();
    if (!(await nicknameFree(db, nick))) continue;
    const created = await db
      .insert(users)
      .values({
        id,
        email,
        passwordHash,
        nickname: nick,
        depositAddress,
        walletPubkey: address,
        walletLinkedAt: now,
        nicknamePickUntil: pickUntil,
        guestOrigin: opts.guest?.id ?? null,
      })
      .onConflictDoNothing()
      .returning({ id: users.id });
    if (created.length === 0) {
      // A parallel sign-up of this wallet won (users_wallet_pubkey_idx / the same placeholder email): sign
      // in to theirs. Otherwise the nickname was taken in between: draw again.
      const raced = await accountOfWallet(db, address);
      if (raced) return { ok: true, status: "signed_in", userId: raced.id, nickname: raced.nickname, address };
      continue;
    }
    const carried = opts.guest?.id ? await carryGuestOnSignUp(db, opts.guest.id, id, now) : null;
    return { ok: true, status: "created", userId: id, nickname: nick, address, pickUntil, carried };
  }
  return { ok: false, error: "nickname_unavailable" };
}

export type NicknamePickResult =
  | { ok: true; nickname: string }
  | { ok: false; error: "bad_nickname" | "name_filtered" | "nickname_taken" | "pick_closed" };

/**
 * The one free nickname pick of a wallet-made account (the picker right after the sign-up). Picking the
 * current name just closes the pick. Same rules as the email sign-up: 2–16 letters, digits or underscores,
 * the chat's nickname filter, unique in any case.
 */
export async function chooseWalletNickname(db: Db, userId: string, nickname: string, now = new Date()): Promise<NicknamePickResult> {
  if (!NICKNAME_RE.test(nickname)) return { ok: false, error: "bad_nickname" };
  const [me] = await db
    .select({ nickname: users.nickname, until: users.nicknamePickUntil })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!me?.until || me.until.getTime() <= now.getTime()) return { ok: false, error: "pick_closed" };
  if (nickname !== me.nickname) {
    if (!nameAllowed(nickname)) return { ok: false, error: "name_filtered" };
    const r = await db.execute(sql`select 1 from users where lower(nickname) = lower(${nickname}) and id <> ${userId}::uuid limit 1`);
    if (r.rows.length > 0) return { ok: false, error: "nickname_taken" };
  }
  try {
    const done = await db
      .update(users)
      .set({ nickname, nicknamePickUntil: null })
      .where(and(eq(users.id, userId), gt(users.nicknamePickUntil, now)))
      .returning({ id: users.id });
    if (done.length === 0) return { ok: false, error: "pick_closed" };
  } catch (e) {
    const code = (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code;
    if (code === "23505") return { ok: false, error: "nickname_taken" };
    throw e;
  }
  return { ok: true, nickname };
}

/** Whether `userId`'s only login is its wallet (a wallet-made account without an email or iDos): unlinking would lock it out. */
export async function walletIsOnlyLogin(db: Db, userId: string): Promise<boolean> {
  const [u] = await db
    .select({ email: users.email, passwordHash: users.passwordHash, idos: users.idosUserId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!u) return false;
  const emailLogin = !u.email.toLowerCase().endsWith(".invalid") && !u.passwordHash.startsWith("!");
  return !emailLogin && !u.idos;
}
