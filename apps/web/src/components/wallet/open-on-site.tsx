"use client";

import { MAIN_SITE_URL } from "@/lib/edition";

/**
 * Inside the iDos Games client wallet hosts are blocked, so wallet actions point to the same account on
 * spoils.gg instead (new tab). A plain absolute link: it works in the Next app and in the iDos shell.
 */
export function OpenOnSiteLink({ path = "/wallet", className, label = "Open on spoils.gg to connect a wallet" }: { path?: string; className?: string; label?: string }) {
  return (
    <a href={`${MAIN_SITE_URL}${path}`} target="_blank" rel="noopener noreferrer" className={className}>
      {label} ↗
    </a>
  );
}
