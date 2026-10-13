import type { MetadataRoute } from "next";
import { NEWS_POSTS } from "@/content/news";
import { INDEXABLE } from "@/lib/seo";
import { SITE_URL } from "@/lib/site-url";

/** /sitemap.xml: the public pages of the main build (empty without NEXT_PUBLIC_SITE_URL or in the iDos edition). */
export default function sitemap(): MetadataRoute.Sitemap {
  const base = SITE_URL;
  if (!base || !INDEXABLE) return [];
  const at = (path: string) => new URL(path, base).toString();
  const newsDates = NEWS_POSTS.map((p) => p.date).filter(Boolean).sort();
  const lastNews = newsDates.length ? new Date(newsDates[newsDates.length - 1]) : undefined;
  return [
    { url: at("/"), changeFrequency: "weekly", priority: 1 },
    { url: at("/play"), changeFrequency: "weekly", priority: 0.9 },
    { url: at("/news"), changeFrequency: "weekly", priority: 0.7, ...(lastNews ? { lastModified: lastNews } : {}) },
    { url: at("/alpha"), changeFrequency: "monthly", priority: 0.5 },
    { url: at("/install"), changeFrequency: "monthly", priority: 0.5 },
    { url: at("/season"), changeFrequency: "daily", priority: 0.6 },
    { url: at("/economy"), changeFrequency: "daily", priority: 0.3 },
    { url: at("/onchain"), changeFrequency: "monthly", priority: 0.3 },
    { url: at("/terms"), changeFrequency: "yearly", priority: 0.1 },
    { url: at("/privacy"), changeFrequency: "yearly", priority: 0.1 },
  ];
}
