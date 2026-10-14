import type { Metadata } from "next";
import Link from "next/link";
import { parseGuildTag, recruitSeatsOpenLabel, type GuildJoinMode } from "@extract/shared";
import { TopBar } from "@/components/top-bar";
import { db } from "@/db/client";
import { publicGuild } from "@/lib/guild/guild";
import type { GuildPublicDto } from "@/lib/guild/types";
import { BRAND } from "@/lib/brand";
import { VerifiedBadge } from "@/components/menu/verified-badge";
import { GuildEmblem, GuildStrip, GuildTag } from "@/components/menu/guild-look";

export const dynamic = "force-dynamic";

const MODE: Record<GuildJoinMode, { label: string; cta: string; hint: string }> = {
  open: { label: "Open", cta: "Join", hint: "Anyone can join right away." },
  request: { label: "By request", cta: "Request to join", hint: "Send a request; an officer lets you in." },
  invite: { label: "Invite only", cta: "Play SPOILS", hint: "Ask an officer of this guild for an invite." },
};

async function load(raw: string): Promise<GuildPublicDto | null> {
  const tag = parseGuildTag(decodeURIComponent(raw));
  if (!tag) return null;
  try {
    return await publicGuild(db, tag);
  } catch (e) {
    console.error("[g] guild failed", e);
    return null;
  }
}

export async function generateMetadata({ params }: { params: Promise<{ tag: string }> }): Promise<Metadata> {
  const g = await load((await params).tag);
  if (!g) return { title: `Guild not found — ${BRAND.name}`, robots: { index: false } };
  const description = `[${g.tag}] ${g.name}: ${g.seats.label}, base ${g.baseLabel}. ${g.description || `Join the guild in ${BRAND.name}, the free PvP extraction shooter.`}`;
  return {
    title: `[${g.tag}] ${g.name} — ${BRAND.name} guild`,
    description,
    alternates: { canonical: `/g/${g.tag}` },
    openGraph: { title: `[${g.tag}] ${g.name} — ${BRAND.name} guild`, description },
    twitter: { card: "summary", title: `[${g.tag}] ${g.name}`, description },
  };
}

/**
 * Public guild invite page /g/<TAG> (docs/GUILDS.md "Ссылка-приглашение", for Telegram / Discord /
 * X): name, tag, the base level (GS §4.1: the base is the guild's status here), what the guild wears (B-7:
 * tag colour and frame, emblem, flag, banner), main and recruit seats (M-1, M-2), verified = season pass
 * holders, description, the roster with
 * verified checks; Join / Request leads to /play?guild=<TAG>, which opens
 * the lobby's Guild panel on this guild (sign-in / register first when needed). Server-rendered.
 */
export default async function GuildPage({ params }: { params: Promise<{ tag: string }> }) {
  const g = await load((await params).tag);
  const play = g ? `/play?guild=${g.tag}` : "/play";
  return (
    <div className="min-h-[100dvh] bg-[#0b0f14] text-white">
      <TopBar />
      <main className="mx-auto flex w-full max-w-2xl flex-col px-4 py-10 md:py-16">
        {!g ? (
          <div className="toon-panel bg-[#161b28]/95 p-8 text-center">
            <h1 className="toon-text text-3xl tracking-wide text-zooa-lime">Guild not found</h1>
            <p className="font-body mt-3 text-white/75">No guild has this tag right now. It may have been disbanded.</p>
            <Link href="/play" className="toon-btn mt-6 inline-flex min-h-12 px-6 text-lg">
              <span className="optical-center">Play {BRAND.name}</span>
            </Link>
          </div>
        ) : (
          <div className="toon-panel bg-[#161b28]/95 p-6 md:p-8">
            <GuildStrip strip={g.look.banner} className="-mx-2 mb-4 h-6 md:-mx-4" label="Guild banner" />
            <p className="text-xs uppercase tracking-[0.25em] text-white/60">{BRAND.name} guild</p>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              {g.look.emblem ? (
                <GuildEmblem emblem={g.look.emblem} size={64} />
              ) : (
                <>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/lobby/menu_guilds.png" alt="" className="h-16 w-16 object-contain" draggable={false} />
                </>
              )}
              <GuildTag tag={g.tag} look={g.look} className="rounded-xl border-[3px] px-2 py-0.5 text-2xl" />
              <h1 className="toon-text min-w-0 break-words text-3xl tracking-wide text-white md:text-4xl">{g.name}</h1>
              <GuildStrip strip={g.look.flag} className="h-8 w-12" label="Guild flag" />
            </div>
            <dl className="font-body mt-5 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
              <div className="rounded-xl bg-white/[0.05] p-3">
                <dt className="text-xs leading-normal text-white/60">Base</dt>
                <dd className="mt-1 text-xl font-bold leading-tight">{g.baseLabel}</dd>
              </div>
              <div className="col-span-2 rounded-xl bg-white/[0.05] p-3">
                <dt className="text-xs leading-normal text-white/60">Seats</dt>
                <dd className="mt-1 text-base font-bold leading-tight tabular-nums sm:text-xl">{g.seats.label}</dd>
              </div>
              <div className="rounded-xl bg-white/[0.05] p-3">
                <dt className="text-xs leading-normal text-white/60">Joining</dt>
                <dd className="mt-1 text-xl font-bold leading-tight">{MODE[g.joinMode].label}</dd>
              </div>
              <div className="rounded-xl bg-white/[0.05] p-3">
                <dt className="text-xs leading-normal text-white/60">Verified</dt>
                <dd className="mt-1 text-xl font-bold leading-tight tabular-nums">{g.verified}</dd>
              </div>
              {g.leader && (
                <div className="rounded-xl bg-white/[0.05] p-3">
                  <dt className="text-xs leading-normal text-white/60">Leader</dt>
                  <dd className="mt-1 truncate text-xl font-bold leading-tight">{g.leader}</dd>
                </div>
              )}
            </dl>
            {g.description && <p className="font-body mt-5 whitespace-pre-line break-words text-base leading-relaxed text-white/85">{g.description}</p>}
            {g.roster.length > 0 && (
              <section aria-labelledby="roster" className="mt-5">
                <h2 id="roster" className="text-xs uppercase tracking-[0.2em] text-white/60">
                  Members
                </h2>
                <ul className="font-body mt-2 grid gap-1.5 sm:grid-cols-2">
                  {g.roster.map((m) => (
                    <li key={m.nickname} className="flex items-center gap-2 rounded-lg bg-white/[0.04] px-3 py-1.5 text-sm">
                      <span className="min-w-0 truncate">{m.nickname}</span>
                      {m.verified && <VerifiedBadge />}
                      <span className="ml-auto shrink-0 text-xs text-white/55">
                        {m.role === "member" ? `${m.recruit ? "Recruit · " : ""}Lv ${m.level}` : `${m.role === "leader" ? "Leader" : "Officer"} · Lv ${m.level}`}
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-white/55">
                  <VerifiedBadge className="mr-1 align-middle" /> verified: has the season pass. <Link href="/season" className="text-sky-300 underline">Season leaderboard</Link>
                </p>
              </section>
            )}
            <div className="mt-6 flex flex-wrap items-center gap-3">
              <Link href={play} className="toon-btn inline-flex min-h-12 px-6 text-lg">
                <span className="optical-center">{g.seats.full && g.joinMode !== "invite" ? `Play ${BRAND.name}` : MODE[g.joinMode].cta}</span>
              </Link>
              <p className="font-body text-sm text-white/70">
                {g.seats.full ? "The guild is full right now." : g.seats.recruitOnly ? recruitSeatsOpenLabel() : MODE[g.joinMode].hint} Free to play in the browser.
              </p>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
