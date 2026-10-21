import type { LinkError } from "./link";
import type { LoginError } from "./login";

/** HTTP status and player-facing copy of each wallet-link failure (routes send both). */
export const LINK_ERRORS: Record<LinkError, { status: number; message: string }> = {
  bad_address: { status: 400, message: "That isn't a Solana address. Try again." },
  bad_message: { status: 400, message: "The wallet signed an unexpected message. Try again." },
  bad_signature: { status: 400, message: "The signature didn't check out. Try again." },
  address_mismatch: { status: 400, message: "The signature is from a different wallet account. Try again." },
  wrong_nonce: { status: 400, message: "This sign-in request isn't valid any more. Try again." },
  nonce_used: { status: 400, message: "This sign-in request was already used. Try again." },
  expired: { status: 400, message: "The sign-in request expired. Try again." },
  wrong_domain: { status: 400, message: "The wallet signed for a different site. Try again from this page." },
  wrong_uri: { status: 400, message: "The wallet signed for a different site. Try again from this page." },
  wrong_chain: { status: 400, message: "The wallet signed for a different Solana network. Try again." },
  wrong_statement: { status: 400, message: "The wallet signed an unexpected message. Try again." },
  address_taken: { status: 409, message: "This wallet is already linked to another account." },
  already_linked: { status: 409, message: "Unlink your current wallet first." },
  unknown_user: { status: 401, message: "Sign in again." },
};

/** HTTP status and player-facing copy of each wallet sign-in failure (POST /api/auth/wallet). */
export const LOGIN_ERRORS: Record<LoginError, { status: number; message: string }> = {
  bad_address: LINK_ERRORS.bad_address,
  bad_message: LINK_ERRORS.bad_message,
  bad_signature: LINK_ERRORS.bad_signature,
  address_mismatch: LINK_ERRORS.address_mismatch,
  wrong_nonce: LINK_ERRORS.wrong_nonce,
  nonce_used: LINK_ERRORS.nonce_used,
  expired: LINK_ERRORS.expired,
  wrong_domain: LINK_ERRORS.wrong_domain,
  wrong_uri: LINK_ERRORS.wrong_uri,
  wrong_chain: LINK_ERRORS.wrong_chain,
  wrong_statement: LINK_ERRORS.wrong_statement,
  nickname_unavailable: { status: 409, message: "Couldn't pick a free nickname. Try again." },
  rate_limited: { status: 429, message: "Too many new accounts from this network. Wait a few minutes and try again." },
};
