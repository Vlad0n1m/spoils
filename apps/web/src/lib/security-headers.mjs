// next.config `headers()` (security audit "security headers"). Plain .mjs so next.config.mjs can
// import it (like edition-frame.mjs).

/**
 * Every page and route:
 *  - X-Content-Type-Options: nosniff, Referrer-Policy: strict-origin-when-cross-origin;
 *  - Strict-Transport-Security (production builds only, so a dev server never pins localhost to
 *    https; no includeSubDomains, the owner adds it once every subdomain is on https).
 * The CSP frame-ancestors rule is NOT here: it depends on the runtime IDOS_TITLE_IDS, so middleware.ts
 * sets it per request (lib/edition-frame.mjs frameAncestorSources). No X-Frame-Options: browsers that
 * know frame-ancestors ignore it, and DENY/SAMEORIGIN would block iDos in old ones.
 * @param {Record<string, string | undefined>} env
 * @returns {{ source: string; headers: { key: string; value: string }[] }[]}
 */
export function securityHeaders(env) {
  const common = [
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  ];
  if (env.NODE_ENV === "production") common.push({ key: "Strict-Transport-Security", value: "max-age=31536000" });
  return [{ source: "/:path*", headers: common }];
}

/**
 * Android APK at /spoils.apk (landing "Play anywhere", src/components/play-anywhere.tsx). In
 * production nginx serves the file from the host (deploy/nginx/spoils.conf, `location = /spoils.apk`)
 * and the request never reaches Next. This rule only covers a copy dropped into the ignored
 * apps/web/public/spoils.apk (local tests, a host without that nginx block): Android's installer
 * needs the package MIME type, and the attachment disposition stops a browser from rendering 29 MB
 * of binary.
 * @returns {{ source: string; headers: { key: string; value: string }[] }[]}
 */
export function apkDownloadHeaders() {
  return [
    {
      source: "/spoils.apk",
      headers: [
        { key: "Content-Type", value: "application/vnd.android.package-archive" },
        { key: "Content-Disposition", value: 'attachment; filename="spoils.apk"' },
        { key: "Cache-Control", value: "public, max-age=300" },
      ],
    },
  ];
}
