import { redirect } from "next/navigation";

/** The Wallet page is gone (tokens top up and withdraw on iDos); old links land in the menu. */
export default function WalletPage() {
  redirect("/play");
}
