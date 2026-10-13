import type { Metadata, Viewport } from "next";
import { Luckiest_Guy, Nunito, Press_Start_2P } from "next/font/google";
import "./globals.css";
import { Providers } from "@/components/providers";
import { LandscapeGuard } from "@/components/landscape-guard";
import { PLATFORM_HINT_SCRIPT } from "@/lib/analytics/hint";
import { BRAND } from "@/lib/brand";
import { SITE_URL } from "@/lib/site-url";
import { INDEXABLE, SEO_DESCRIPTION, SEO_KEYWORDS, SEO_TITLE } from "@/lib/seo";

const luckiestGuy = Luckiest_Guy({
  weight: "400",
  subsets: ["latin"],
  variable: "--font-luckiest-guy",
  display: "swap",
});

/**
 * Readable body font for paragraphs and long copy (Luckiest Guy is caps-only and tiring past a
 * line). next/font self-hosts it at build time, so there is no runtime request to Google.
 */
const nunito = Nunito({
  subsets: ["latin"],
  variable: "--font-body",
  display: "swap",
});

const pixel = Press_Start_2P({
  weight: "400",
  subsets: ["latin"],
  variable: "--font-pixel",
  display: "swap",
});

const OG_IMAGE = { url: "/og.jpg", width: 1264, height: 848, alt: `${BRAND.name}: top-down PvP extraction shooter` };

export const metadata: Metadata = {
  // Pages without their own title get the search title (the landing).
  title: SEO_TITLE,
  description: SEO_DESCRIPTION,
  keywords: SEO_KEYWORDS,
  applicationName: BRAND.name,
  // Installable fullscreen landscape app (the Android TWA build packs this manifest).
  manifest: "/manifest.webmanifest",
  icons: { icon: "/icon-192.png?v=2", apple: "/icon-192.png?v=2" },
  // iPhone "Add to Home Screen" (/install): opens without the Safari bars, under the notch.
  appleWebApp: { capable: true, title: BRAND.name, statusBarStyle: "black-translucent" },
  // The iDos edition is the same game on another host: keep it out of search (robots.ts too).
  robots: INDEXABLE ? { index: true, follow: true } : { index: false, follow: false },
  // Search Console ownership via meta tag, when the env names a token (baked in at build).
  ...(process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION
    ? { verification: { google: process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION } }
    : {}),
  // Absolute og:url / og:image only when NEXT_PUBLIC_SITE_URL names the public origin (lib/site-url.ts).
  ...(SITE_URL
    ? {
        metadataBase: SITE_URL,
        openGraph: { type: "website", siteName: BRAND.name, title: SEO_TITLE, description: SEO_DESCRIPTION, images: [OG_IMAGE] },
        twitter: { card: "summary_large_image", title: SEO_TITLE, description: SEO_DESCRIPTION, images: [OG_IMAGE.url] },
      }
    : {}),
};

/** Phones: no pinch / double-tap zoom (no tap delay on the touch controls), content under the notch. */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: "#08070B",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${luckiestGuy.variable} ${nunito.variable} ${pixel.variable}`}>
      <body className={`${luckiestGuy.className} min-h-screen bg-ink-900 text-white`}>
        {/* First-party platform hint for the admin analytics (lib/analytics/hint.ts), before hydration. */}
        <script dangerouslySetInnerHTML={{ __html: PLATFORM_HINT_SCRIPT }} />
        <Providers>{children}</Providers>
        <LandscapeGuard />
      </body>
    </html>
  );
}
