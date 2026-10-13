import Link from "next/link";
import { Reveal } from "@/components/reveal";

/**
 * Landing "Play anywhere" block: the same game in a desktop browser, a phone browser and the Android
 * APK (tested on Solana Seeker). The APK is served by nginx at /spoils.apk (deploy/nginx/spoils.conf,
 * docs/OPERATIONS.md "Android APK download"), not by Next, so it never lands in git or the web image.
 */
export const APK_HREF = "/spoils.apk";

const stroke = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

function MonitorIcon() {
  return (
    <svg viewBox="0 0 48 48" className="h-12 w-12" aria-hidden>
      <rect x="5" y="8" width="38" height="26" rx="4" {...stroke} strokeWidth={3} />
      <path d="M5 15h38" {...stroke} strokeWidth={3} />
      <circle cx="10" cy="11.5" r="1.2" fill="currentColor" />
      <circle cx="14" cy="11.5" r="1.2" fill="currentColor" />
      <path d="M21 20.5l7 4.5-7 4.5z" fill="currentColor" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" />
      <path d="M18 40h12M24 34v6" {...stroke} strokeWidth={3} />
    </svg>
  );
}

function PhoneIcon() {
  return (
    <svg viewBox="0 0 48 48" className="h-12 w-12" aria-hidden>
      <rect x="13" y="4" width="22" height="40" rx="5" {...stroke} strokeWidth={3} />
      <path d="M21 9h6" {...stroke} strokeWidth={3} />
      <path d="M21.5 19.5l7 4.5-7 4.5z" fill="currentColor" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" />
      <path d="M22 38.5h4" {...stroke} strokeWidth={3} />
    </svg>
  );
}

function SeekerIcon() {
  // A phone with a down-arrow into a tray: "an app you install", no third-party logo.
  return (
    <svg viewBox="0 0 48 48" className="h-12 w-12" aria-hidden>
      <rect x="11" y="3" width="26" height="42" rx="6" {...stroke} strokeWidth={3} />
      <circle cx="24" cy="8.5" r="1.6" fill="currentColor" />
      <path d="M24 15v13M18.5 22.5L24 28l5.5-5.5" {...stroke} strokeWidth={3} />
      <path d="M17 32.5v4h14v-4" {...stroke} strokeWidth={3} />
    </svg>
  );
}

type Platform = {
  key: string;
  title: string;
  line: string;
  icon: React.ReactNode;
  cta: { href: string; label: string; download?: boolean };
  /** A second, smaller button under the CTA (the phone card: the iPhone Home Screen guide on /install). */
  guide?: { href: string; label: string };
};

const PLATFORMS: Platform[] = [
  {
    key: "browser",
    title: "Browser",
    line: "Desktop Chrome, Firefox, Safari or Edge. No install, no wallet needed.",
    icon: <MonitorIcon />,
    cta: { href: "/play", label: "Play in browser" },
  },
  {
    key: "phone",
    title: "Phone",
    line: "iPhone or Android, right in the mobile browser. Touch controls, no install.",
    icon: <PhoneIcon />,
    cta: { href: "/play", label: "Play on phone" },
    guide: { href: "/install", label: "iPhone guide" },
  },
  {
    key: "seeker",
    title: "Seeker",
    line: "Android APK, tested on Solana Seeker. Full screen, installs in seconds.",
    icon: <SeekerIcon />,
    cta: { href: APK_HREF, label: "Download APK", download: true },
  },
];

const VISIBLE = PLATFORMS;

const chip =
  "inline-flex min-h-11 items-center gap-1.5 rounded-full border-[3px] border-black px-3 text-sm tracking-wide shadow-[0_3px_0_#000] transition-[transform,box-shadow] active:translate-y-[2px] active:shadow-[0_1px_0_#000] [&_svg]:h-6 [&_svg]:w-6";

/**
 * Chips right under the hero PLAY button: Browser and Phone jump to the block below, the APK chip
 * downloads straight away.
 */
export function PlayAnywhereHint() {
  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      {VISIBLE.map((p) =>
        p.cta.download ? (
          <a key={p.key} href={p.cta.href} download="spoils.apk" className={`${chip} bg-zooa-lime text-black`}>
            {p.icon}
            <span className="optical-center">{p.title} APK</span>
          </a>
        ) : (
          <a key={p.key} href="#play-anywhere" className={`${chip} bg-[#1d2333]/90 text-white hover:text-zooa-lime`}>
            <span className="text-zooa-lime">{p.icon}</span>
            <span className="optical-center">{p.title}</span>
          </a>
        ),
      )}
    </div>
  );
}

export function PlayAnywhere() {
  return (
    <section id="play-anywhere" className="scroll-mt-4 bg-[#0a100c] px-4 py-14 md:px-8 md:py-20">
      <div className="mx-auto max-w-6xl">
        <Reveal as="h2" className="toon-text text-center text-4xl tracking-wide text-white md:text-6xl">
          Play anywhere
        </Reveal>
        <Reveal as="p" delay={60} className="font-body mt-3 text-center text-base font-semibold text-white/75 md:text-lg">
          {VISIBLE.map((p) => p.title).join(" · ")}. One account, one live map, the same raid on every screen.
        </Reveal>
        <div
          className={`mt-10 grid grid-cols-1 gap-5 sm:grid-cols-2 ${VISIBLE.length === 3 ? "lg:grid-cols-3" : "lg:mx-auto lg:max-w-4xl"}`}
        >
          {VISIBLE.map((p, i) => (
            <Reveal
              key={p.key}
              delay={i * 90}
              className={`toon-panel flex flex-col bg-[#1d2333] p-5 md:p-6 ${
                p.key === "seeker" ? "sm:col-span-2 lg:col-span-1 ring-2 ring-zooa-lime/60" : ""
              }`}
            >
              <div className="flex items-center gap-4">
                <span className="grid h-16 w-16 shrink-0 place-items-center rounded-xl border-[3px] border-black bg-[#0a100c] text-zooa-lime shadow-[0_3px_0_#000]">
                  {p.icon}
                </span>
                <h3 className="text-3xl tracking-wide text-zooa-lime">{p.title}</h3>
              </div>
              <p className="font-body mt-4 flex-1 text-base leading-relaxed text-white/80">{p.line}</p>
              {p.cta.download ? (
                <a
                  href={p.cta.href}
                  download="spoils.apk"
                  type="application/vnd.android.package-archive"
                  className="toon-btn mt-5 min-h-14 gap-2 text-xl tracking-wide"
                >
                  <svg viewBox="0 0 24 24" className="h-6 w-6" aria-hidden>
                    <path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14" {...stroke} strokeWidth={3} />
                  </svg>
                  <span className="optical-center">{p.cta.label}</span>
                </a>
              ) : (
                <Link href={p.cta.href} className="toon-btn-ghost mt-5 min-h-14 text-xl tracking-wide">
                  <span className="optical-center">{p.cta.label}</span>
                </Link>
              )}
              {p.guide ? (
                <Link href={p.guide.href} className="toon-btn mt-3 min-h-12 gap-2 text-base tracking-wide">
                  <svg viewBox="0 0 24 24" className="h-5 w-5" aria-hidden>
                    <path d="M12 3v12M8 7l4-4 4 4M8 10H6a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-9a1 1 0 0 0-1-1h-2" {...stroke} strokeWidth={2.5} />
                  </svg>
                  <span className="optical-center">{p.guide.label}</span>
                </Link>
              ) : null}
            </Reveal>
          ))}
        </div>
      </div>
    </section>
  );
}
