"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { AudioSettingsButton } from "./audio-settings";
import { AuthButton } from "./auth-button";
import { BRAND } from "@/lib/brand";
import { LEGACY_ECONOMY_UI } from "@/lib/lobby/economy-ui";

function navLinkClass(active: boolean) {
  return [
    "text-sm tracking-wide transition",
    active ? "text-zooa-lime" : "text-white/70 hover:text-white",
  ].join(" ");
}

export function TopBar() {
  const path = usePathname();
  return (
    <header className="sticky top-0 z-50 border-b-[3px] border-black bg-[#0d1119]/85 backdrop-blur">
      <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-3 md:px-8">
        <Link href="/" className="toon-text-thin text-xl tracking-wide text-zooa-lime md:text-2xl">
          <span className="optical-center">{BRAND.name}</span>
        </Link>
        <nav className="flex items-center gap-3 text-sm md:gap-5">
          <Link href="/play" className={navLinkClass(path === "/play" || path.startsWith("/play/"))}>
            Play
          </Link>
          <Link href="/economy" className={navLinkClass(path === "/economy")}>
            Economy
          </Link>
          {/* The SOL kit / SOL escrow page: hidden with economy v2 (lib/lobby/economy-ui.ts). */}
          {LEGACY_ECONOMY_UI && (
            <Link href="/onchain" className={`hidden sm:inline ${navLinkClass(path === "/onchain")}`}>
              On chain
            </Link>
          )}
          {/* Narrow portrait phones: no room next to the account buttons (the menu's News panel links here). */}
          <Link href="/news" className={`hidden sm:inline ${navLinkClass(path === "/news")}`}>
            News
          </Link>
          <AudioSettingsButton direction="down" align="right" />
          <AuthButton />
        </nav>
      </div>
    </header>
  );
}
