"use client";

import { useEffect, useRef } from "react";
import { Poller } from "@/lib/lobby/poller";
import { usePageVisible } from "@/lib/lobby/use-world";

/**
 * The season views' poll (WP-15, plan decisions 319 and 323) on the lobby's Poller (lib/lobby/poller.ts, tested in
 * poller.test.ts): `load` runs once as soon as it is enabled — whatever the page visibility, so a webview that starts
 * hidden (the iDos frame, a phone tab opened in the background) still gets its first answer — and again whenever it
 * changes (a new tab or scope); then every `ms` while the browser tab is visible. A hidden tab never polls (phones), a
 * tab that turns visible again reads at once (unless the last read is a few seconds old). `enabled` false (the
 * parent does not show the view) stops everything.
 */
export function useVisiblePoll(load: () => unknown, ms: number, enabled = true): void {
  const visible = usePageVisible();
  const poller = useRef<Poller | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const p = new Poller(() => void load(), ms);
    poller.current = p;
    p.start();
    return () => {
      p.dispose();
      if (poller.current === p) poller.current = null;
    };
  }, [load, ms, enabled]);
  useEffect(() => {
    poller.current?.setActive(enabled && visible);
  }, [load, ms, enabled, visible]);
}
