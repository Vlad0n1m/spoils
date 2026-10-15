"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";

const LINKS = [
  { href: "/admin", label: "Обзор" },
  { href: "/admin/retention", label: "Retention" },
  { href: "/admin/funnel", label: "Воронка" },
  { href: "/admin/players", label: "Игроки" },
  { href: "/admin/gameplay", label: "Геймплей" },
  { href: "/admin/economy", label: "Экономика" },
  { href: "/admin/feedback", label: "Обратная связь" },
  { href: "/admin/replays", label: "Реплеи" },
  { href: "/admin/params", label: "Параметры" },
  { href: "/admin/testers", label: "Тестеры" },
  { href: "/admin/invariants", label: "Инварианты" },
  { href: "/admin/integrity", label: "Целостность" },
  { href: "/admin/season", label: "Конец сезона" },
  { href: "/admin/moderation", label: "Модерация" },
] as const;

/**
 * /admin section tabs (client only for the active state). One row that scrolls sideways: on a phone it
 * takes the header's full width under the logo, on a desktop it sits beside it.
 */
export function AdminNav() {
  const path = usePathname();
  const ref = useRef<HTMLElement>(null);
  // On a phone the active tab may sit past the right edge: bring it into view on every navigation.
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [path]);
  return (
    <nav
      ref={ref}
      aria-label="Разделы админки"
      className="-mx-1 order-last flex w-full min-w-0 snap-x gap-1 overflow-x-auto px-1 pb-1 [scrollbar-width:thin] lg:order-none lg:w-auto lg:flex-1 lg:pb-0"
    >
      {LINKS.map((l) => {
        const active = l.href === "/admin" ? path === "/admin" : path === l.href || path?.startsWith(`${l.href}/`);
        return (
          <Link
            key={l.href}
            href={l.href}
            aria-current={active ? "page" : undefined}
            className={`inline-flex min-h-[44px] shrink-0 snap-start items-center whitespace-nowrap rounded-lg px-3 text-sm font-semibold transition-colors ${
              active ? "bg-white/10 text-white" : "text-white/60 hover:bg-white/5 hover:text-white"
            }`}
          >
            {l.label}
          </Link>
        );
      })}
    </nav>
  );
}
