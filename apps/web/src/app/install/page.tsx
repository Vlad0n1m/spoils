import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { TopBar } from "@/components/top-bar";
import { BRAND } from "@/lib/brand";

const DESCRIPTION = `Play ${BRAND.name} on iPhone: add it to your Home Screen from Safari and it opens full screen like an app. Android too.`;

export const metadata: Metadata = {
  alternates: { canonical: "/install" },
  title: `Play on iPhone — ${BRAND.name}`,
  description: DESCRIPTION,
  openGraph: { title: `Play ${BRAND.name} on your phone`, description: DESCRIPTION, type: "website", siteName: BRAND.name },
};

const linkCls = "font-semibold text-zooa-lime underline decoration-2 underline-offset-2 hover:text-white";

/** The iOS Share glyph (a square with an arrow up), drawn so the guide shows the button to look for. */
function ShareGlyph({ className = "h-5 w-5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3v12" />
      <path d="M8 7l4-4 4 4" />
      <path d="M8 10H6a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-9a1 1 0 0 0-1-1h-2" />
    </svg>
  );
}

/** The "Add to Home Screen" glyph (a plus in a rounded square). */
function AddGlyph({ className = "h-5 w-5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden>
      <rect x="4" y="4" width="16" height="16" rx="4" />
      <path d="M12 8v8M8 12h8" />
    </svg>
  );
}

/** The "•••" button of the iOS 26 Safari tab bar. */
function MoreGlyph({ className = "h-5 w-5" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
      <circle cx="5" cy="12" r="2" />
      <circle cx="12" cy="12" r="2" />
      <circle cx="19" cy="12" r="2" />
    </svg>
  );
}

/** An inline "button" chip naming what to tap. */
function Tap({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <span className="mx-0.5 inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border-2 border-black bg-white px-2 py-0.5 align-middle text-[0.9em] font-extrabold text-[#0a7cff] shadow-[0_2px_0_#000]">
      {icon}
      {children}
    </span>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="toon-panel flex gap-4 bg-[#161b28]/95 p-4 md:p-5">
      <span
        className="toon-text-thin flex h-10 w-10 shrink-0 items-center justify-center rounded-full border-[3px] border-black bg-zooa-lime text-xl text-black"
        aria-hidden
      >
        {n}
      </span>
      <div className="min-w-0">
        <h3 className="toon-text-thin text-xl leading-tight tracking-wide text-white md:text-2xl">{title}</h3>
        <div className="font-body mt-2 space-y-2 text-[0.95rem] leading-relaxed text-white/80 md:text-base">{children}</div>
      </div>
    </li>
  );
}

/**
 * Public /install (Vlad 13.10): how to play on an iPhone — Safari's Share → Add to Home Screen, which
 * opens the game full screen from its own icon (the manifest and appleWebApp in app/layout.tsx), and
 * a short Android note. Server-rendered, no client JS of its own; reads in portrait like /alpha.
 */
export default function InstallPage() {
  return (
    <div className="min-h-[100dvh] bg-[#0b0f14] text-white">
      <TopBar />
      <main className="mx-auto w-full max-w-3xl px-4 pb-12 pt-6 md:px-6 md:pt-10">
        <p className="text-xs uppercase tracking-[0.25em] text-white/70 lg:text-[0.8125rem]">Mobile</p>
        <div className="mt-2 flex flex-wrap items-end justify-between gap-4">
          <h1 className="toon-text text-4xl tracking-wide text-zooa-lime md:text-6xl">Play on iPhone</h1>
          <Link href="/play" className="toon-btn-ghost min-h-11 px-4 text-sm">
            <span className="optical-center">← Back to the menu</span>
          </Link>
        </div>
        <p className="font-body mt-3 max-w-[62ch] text-base leading-relaxed text-white/75">
          {BRAND.name} runs in the browser — no App Store needed. Add it to your Home Screen once and it opens from its own
          icon, full screen, without the Safari bars. Takes 20 seconds.
        </p>

        <h2 className="toon-text-thin mt-8 text-2xl tracking-wide text-white md:text-3xl">iPhone and iPad</h2>
        <ol className="mt-4 flex flex-col gap-4">
          <Step n={1} title="Open the game in Safari">
            <p>
              Open <strong className="text-white">spoils.gg</strong> in <strong className="text-white">Safari</strong>. Chrome on
              iPhone works too: its Share button is in the address bar.
            </p>
          </Step>
          <Step n={2} title="Tap Share">
            <p>
              Tap the <Tap icon={<ShareGlyph className="h-4 w-4" />}>Share</Tap> button at the bottom of the screen.
            </p>
            <p className="text-white/65">
              On iOS 26 with the compact tab bar, tap <Tap icon={<MoreGlyph className="h-4 w-4" />}>More</Tap> first, then{" "}
              <Tap icon={<ShareGlyph className="h-4 w-4" />}>Share</Tap>.
            </p>
          </Step>
          <Step n={3} title="Add to Home Screen">
            <p>
              Scroll the list down and tap <Tap icon={<AddGlyph className="h-4 w-4" />}>Add to Home Screen</Tap>. Don&apos;t see
              it? Tap <strong className="text-white">View More</strong> or <strong className="text-white">Edit Actions</strong> at
              the bottom of the list.
            </p>
          </Step>
          <Step n={4} title="Tap Add">
            <p>
              Keep <strong className="text-white">Open as Web App</strong> switched on (if your iOS shows it), leave the name{" "}
              <strong className="text-white">{BRAND.name}</strong> and tap <Tap>Add</Tap> in the top right corner.
            </p>
          </Step>
          <Step n={5} title="Play from the icon">
            <p>
              Open {BRAND.name} from the new icon on your Home Screen and turn the phone sideways — the game plays in landscape.
              Switch off <strong className="text-white">Portrait Orientation Lock</strong> in Control Center if it does not
              rotate.
            </p>
          </Step>
        </ol>

        <section className="toon-panel mt-6 bg-[#161b28]/95 p-4 md:p-6" aria-labelledby="tips-title">
          <h2 id="tips-title" className="toon-text-thin text-xl tracking-wide text-zooa-lime md:text-2xl">
            Good to know
          </h2>
          <ul className="font-body mt-3 list-disc space-y-2 pl-5 text-[0.95rem] leading-relaxed text-white/80 marker:text-white/50 md:text-base">
            <li>
              The Home Screen app keeps its own login: sign in once more inside it. A guest&apos;s stash in Safari does not move
              over on its own — sign up in Safari first, then sign in from the icon.
            </li>
            <li>Play on Wi-Fi or a good 4G/5G signal: the raid is live PvP with other players.</li>
            <li>Switch Silent mode off to hear the game — footsteps and shots matter.</li>
          </ul>
        </section>

        <section className="toon-panel mt-6 bg-[#161b28]/95 p-4 md:p-6" aria-labelledby="android-title">
          <h2 id="android-title" className="toon-text-thin text-xl tracking-wide text-zooa-lime md:text-2xl">
            Android
          </h2>
          <p className="font-body mt-3 text-[0.95rem] leading-relaxed text-white/80 md:text-base">
            Open <strong className="text-white">spoils.gg</strong> in Chrome, tap the <Tap icon={<MoreGlyph className="h-4 w-4 rotate-90" />}>Menu</Tap>{" "}
            and choose <strong className="text-white">Install app</strong> or <strong className="text-white">Add to Home screen</strong>.
          </p>
        </section>

        <div className="mt-8 flex flex-wrap items-center gap-4">
          <Link href="/play" className="toon-btn min-h-14 px-8 text-xl tracking-wide">
            <span className="optical-center">Play now</span>
          </Link>
          <Link href="/alpha" className={linkCls}>
            Alpha rules
          </Link>
        </div>
      </main>
    </div>
  );
}
