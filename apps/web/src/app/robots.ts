import type { MetadataRoute } from "next";
import { INDEXABLE } from "@/lib/seo";
import { SITE_URL } from "@/lib/site-url";

/** /robots.txt: the main build lets crawlers in (minus private pages); the iDos edition stays out. */
export default function robots(): MetadataRoute.Robots {
  if (!INDEXABLE) return { rules: { userAgent: "*", disallow: "/" } };
  return {
    rules: { userAgent: "*", allow: "/", disallow: ["/api/", "/admin", "/auth/", "/dev/", "/wallet"] },
    ...(SITE_URL ? { sitemap: new URL("/sitemap.xml", SITE_URL).toString(), host: SITE_URL.origin } : {}),
  };
}
