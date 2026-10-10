"use client";

import { useEffect, useId, useRef } from "react";
import clsx from "clsx";
import { TAB_LABEL } from "@/lib/lobby/panels";

export type PanelVariant = "screen" | "drawer-left" | "drawer-right" | "drawer-right-wide";

/**
 * Landscape phones (≤ 500 px tall, md+): every panel, drawers included, covers the whole screen like
 * on a portrait phone; the safe-area padding of the section and header keeps it out of the notch.
 */
const SHORT =
  "md:[@media(max-height:500px)]:!inset-0 md:[@media(max-height:500px)]:!m-0 md:[@media(max-height:500px)]:!w-auto md:[@media(max-height:500px)]:!max-w-none md:[@media(max-height:500px)]:!rounded-none md:[@media(max-height:500px)]:!animate-sheet-up";

const VARIANT: Record<PanelVariant, string> = {
  screen: `md:inset-x-4 md:top-[4.5rem] md:bottom-4 md:mx-auto md:max-w-7xl md:animate-panel-in ${SHORT}`,
  "drawer-left": `md:left-4 md:right-auto md:top-[4.5rem] md:bottom-4 md:w-[min(36rem,calc(100vw-2rem))] md:animate-drawer-in-left ${SHORT}`,
  "drawer-right": `md:right-4 md:left-auto md:top-[4.5rem] md:bottom-4 md:w-[min(36rem,calc(100vw-2rem))] md:animate-drawer-in-right ${SHORT}`,
  "drawer-right-wide": `md:right-4 md:left-auto md:top-[4.5rem] md:bottom-4 md:w-[min(44rem,calc(100vw-2rem))] md:animate-drawer-in-right ${SHORT}`,
};

/**
 * Panel shell of the main menu (WORLD v6 spec §6.3): "screen" (Inventory, Shop) or a drawer from
 * its button's side (Info left; News, Leaderboards right). Full screen on phones, portrait and
 * landscape, inside the safe area.
 * role=dialog + aria-modal; the menu behind is `inert`, which is the focus trap. Focus lands on the
 * title on open; Escape (unless a dialog inside the panel is open), the × and the backdrop close
 * it. Tabs: role=tablist, ←/→ switch. The body never scrolls: it is a flex column of the free height
 * and each tab fits it by layout or pages its lists (components/paged.tsx).
 */
export function Panel({
  title,
  variant,
  tabs,
  tab,
  onTab,
  onClose,
  headerExtra,
  tabLabels,
  children,
}: {
  title: string;
  variant: PanelVariant;
  tabs: readonly string[];
  tab: string;
  onTab: (t: string) => void;
  onClose: () => void;
  headerExtra?: React.ReactNode;
  /** Labels of tabs outside the URL panels (lib/lobby/panels TAB_LABEL covers those). */
  tabLabels?: Readonly<Record<string, string>>;
  children: React.ReactNode;
}) {
  const id = useId();
  const section = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);

  // Nothing in the body scrolls (every tab fits or pages); undo a focus scroll the browser made.
  useEffect(() => {
    body.current?.scrollTo({ top: 0 });
  }, [tab]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const inner = section.current?.querySelector('[role="dialog"][aria-modal="true"]');
      if (inner) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const onTabKey = (e: React.KeyboardEvent<HTMLButtonElement>, i: number) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const j = (i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length;
    onTab(tabs[j]!);
    tabRefs.current[j]?.focus();
  };

  return (
    <div className="fixed inset-0 z-40">
      <div className="absolute inset-0 bg-black/55 animate-panel-in motion-reduce:animate-none" onClick={onClose} aria-hidden />
      <section
        ref={section}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        className={clsx(
          // The header and body pad themselves out of the camera cutout (--safe-*, viewport-fit=cover;
          // 0 elsewhere), so the backgrounds still run to the screen edges.
          "toon-panel absolute inset-0 flex flex-col overflow-hidden rounded-none bg-[#121722]/[0.97] animate-sheet-up motion-reduce:animate-none md:rounded-2xl",
          VARIANT[variant],
        )}
      >
        {/* Landscape phones (≤ 500 px tall): title, tabs, chip and × on one row, so the body keeps
            most of the height instead of ~170 px; the tabs get narrower so the side sheets' three tabs
            (Friends) fit beside the chip and × instead of the last one scrolling out of sight. */}
        <header className="flex flex-wrap items-center gap-3 border-b-[3px] border-black bg-[linear-gradient(180deg,#26314d,#18203a)] pb-3 pl-[calc(0.75rem+var(--safe-l))] pr-[calc(0.75rem+var(--safe-r))] pt-[calc(0.75rem+var(--safe-t))] shadow-[inset_0_3px_0_rgba(255,255,255,0.12)] md:pl-[calc(1.25rem+var(--safe-l))] md:pr-[calc(1.25rem+var(--safe-r))] [@media(max-height:500px)]:flex-nowrap [@media(max-height:500px)]:pb-2 [@media(max-height:500px)]:pt-[calc(0.5rem+var(--safe-t))]">
          <button
            type="button"
            onClick={onClose}
            aria-label="Back"
            className="menu-chip grid h-11 w-11 shrink-0 place-items-center bg-white text-black md:hidden"
          >
            <svg viewBox="0 0 20 20" className="h-5 w-5" aria-hidden>
              <path d="M12.5 4 6.5 10l6 6" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <h2
            ref={heading}
            id={`${id}-title`}
            tabIndex={-1}
            className="menu-label mr-auto text-3xl leading-none tracking-wide text-white focus:outline-none md:text-4xl [@media(max-height:500px)]:mr-0 [@media(max-height:500px)]:shrink-0 [@media(max-height:500px)]:!text-2xl"
          >
            <span className="optical-center">{title}</span>
          </h2>
          {headerExtra && <div className="contents [@media(max-height:500px)]:flex [@media(max-height:500px)]:shrink-0 [@media(max-height:500px)]:order-2 [@media(max-height:500px)]:empty:hidden">{headerExtra}</div>}
          <button
            type="button"
            onClick={onClose}
            aria-label={`Close ${title}`}
            className="menu-chip hidden h-11 w-11 shrink-0 place-items-center bg-[linear-gradient(180deg,#fb7185,#e11d48)] text-white focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70 md:grid [@media(max-height:500px)]:order-3"
          >
            <svg viewBox="0 0 20 20" className="h-5 w-5" aria-hidden>
              <path d="M5 5l10 10M15 5 5 15" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" />
            </svg>
          </button>
          {tabs.length > 1 && (
            <div
              role="tablist"
              aria-label={`${title} sections`}
              className="flex w-full gap-2 overflow-hidden px-0.5 pb-1.5 pt-0.5 [@media(max-height:500px)]:order-1 [@media(max-height:500px)]:w-auto [@media(max-height:500px)]:min-w-0 [@media(max-height:500px)]:flex-1"
            >
              {tabs.map((t, i) => {
                const on = t === tab;
                return (
                  <button
                    key={t}
                    ref={(el) => {
                      tabRefs.current[i] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={on}
                    aria-controls={`${id}-body`}
                    tabIndex={on ? 0 : -1}
                    onClick={() => onTab(t)}
                    onKeyDown={(e) => onTabKey(e, i)}
                    className={clsx(
                      "menu-chip min-h-11 shrink-0 px-4 text-sm tracking-wide focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70 md:text-base [@media(max-height:500px)]:px-3 [@media(max-height:500px)]:text-sm",
                      // Four tabs (Daily tasks with Earn) fit a 375 px phone only a little tighter.
                      tabs.length > 3 && "[@media(max-width:639px)]:px-2.5 [@media(max-width:639px)]:text-[0.8125rem]",
                      on
                        ? "bg-[linear-gradient(180deg,#f0ff7a,#ccff00_55%,#a6d400)] text-black"
                        : "bg-[#141a29] text-white/85 hover:text-white",
                    )}
                  >
                    <span className="optical-center">{tabLabels?.[t] ?? TAB_LABEL[t] ?? t}</span>
                  </button>
                );
              })}
            </div>
          )}
        </header>
        <div
          ref={body}
          id={`${id}-body`}
          role={tabs.length > 1 ? "tabpanel" : undefined}
          onScroll={(e) => {
            e.currentTarget.scrollTop = 0;
          }}
          className="flex min-h-0 flex-1 flex-col overflow-hidden pb-[calc(0.75rem+var(--safe-b))] pl-[calc(0.75rem+var(--safe-l))] pr-[calc(0.75rem+var(--safe-r))] pt-3 md:pb-[calc(1.5rem+var(--safe-b))] md:pl-[calc(1.5rem+var(--safe-l))] md:pr-[calc(1.5rem+var(--safe-r))] md:pt-6 [@media(max-height:500px)]:!pl-[calc(0.75rem+var(--safe-l))] [@media(max-height:500px)]:!pr-[calc(0.75rem+var(--safe-r))] [@media(max-height:500px)]:!pb-[calc(0.5rem+var(--safe-b))] [@media(max-height:500px)]:!pt-2"
        >
          {children}
        </div>
      </section>
    </div>
  );
}
