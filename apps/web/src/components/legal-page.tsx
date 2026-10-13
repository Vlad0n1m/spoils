import Link from "next/link";
import type { ReactNode } from "react";
import { TopBar } from "@/components/top-bar";
import { BRAND } from "@/lib/brand";

export const legalLinkCls = "font-semibold text-zooa-lime underline decoration-2 underline-offset-2 hover:text-white";

/** "13 October 2026" from "2026-10-13". */
export function fmtLegalDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/** One numbered block of a legal page: a heading and paragraphs / lists as children. */
export function LegalSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="toon-panel scroll-mt-20 bg-[#161b28]/95 p-4 md:p-6">
      <h2 id={`${id}-title`} className="toon-text-thin text-xl leading-tight tracking-wide text-zooa-lime md:text-2xl">
        {title}
      </h2>
      <div className="font-body mt-3 space-y-3 text-[0.95rem] leading-relaxed text-white/80 md:text-base [&_li]:pl-1 [&_strong]:font-extrabold [&_strong]:text-white [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-5 [&_ul]:marker:text-white/50">
        {children}
      </div>
    </section>
  );
}

/**
 * Shell of the public /terms and /privacy pages (Solana Mobile dApp Store listing): the same dark
 * content-page look as /alpha and /news, server-rendered with no client JS of its own.
 */
export function LegalPage({
  kicker,
  title,
  effective,
  intro,
  sections,
  children,
}: {
  kicker: string;
  title: string;
  /** Effective date, YYYY-MM-DD. */
  effective: string;
  intro: ReactNode;
  /** [id, label] of the sections, for the contents list. */
  sections: [string, string][];
  children: ReactNode;
}) {
  return (
    <div className="min-h-[100dvh] bg-[#0b0f14] text-white">
      <TopBar />
      <main className="mx-auto w-full max-w-3xl px-4 pb-12 pt-6 md:px-6 md:pt-10">
        <p className="text-xs uppercase tracking-[0.25em] text-white/70 lg:text-[0.8125rem]">{kicker}</p>
        <div className="mt-2 flex flex-wrap items-end justify-between gap-4">
          <h1 className="toon-text text-4xl tracking-wide text-zooa-lime md:text-6xl">{title}</h1>
          <Link href="/play" className="toon-btn-ghost min-h-11 px-4 text-sm">
            <span className="optical-center">← Back to the menu</span>
          </Link>
        </div>
        <p className="font-body mt-3 text-sm text-white/60">
          Effective <time dateTime={effective}>{fmtLegalDate(effective)}</time>
        </p>
        <div className="font-body mt-3 max-w-[62ch] space-y-3 text-base leading-relaxed text-white/75">{intro}</div>

        <nav aria-label="Sections" className="toon-panel mt-6 bg-[#161b28]/95 p-4">
          <ol className="font-body grid list-decimal gap-x-6 gap-y-1.5 pl-5 text-sm marker:text-white/50 sm:grid-cols-2">
            {sections.map(([id, label]) => (
              <li key={id}>
                <a href={`#${id}`} className="font-semibold text-white/85 hover:text-zooa-lime">
                  {label}
                </a>
              </li>
            ))}
          </ol>
        </nav>

        <div className="mt-6 flex flex-col gap-5">{children}</div>

        <p className="font-body mt-10 flex flex-wrap gap-x-6 gap-y-2 text-sm text-white/75">
          <Link href="/" className="hover:text-zooa-lime">
            {BRAND.name} home →
          </Link>
          <Link href="/terms" className="hover:text-zooa-lime">
            Terms of Use →
          </Link>
          <Link href="/privacy" className="hover:text-zooa-lime">
            Privacy Policy →
          </Link>
          <Link href="/alpha" className="hover:text-zooa-lime">
            Alpha rules →
          </Link>
        </p>
      </main>
    </div>
  );
}
