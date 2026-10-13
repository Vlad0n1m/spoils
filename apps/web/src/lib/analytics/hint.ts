import { PLATFORM_COOKIE } from "./types";

/**
 * The platform hint (lib/analytics/platform.ts detectPlatform): an inline script of the root layout,
 * run before hydration so the lobby's first API call already carries it. It writes the first-party
 * PLATFORM_COOKIE on every page load (the TWA shares Chrome's cookie jar, so a stale "apk" must be
 * overwritten when the same phone opens the site in the browser):
 * - "apk": Android and the page runs as an installed app (display-mode fullscreen / standalone: the
 *   TWA and an installed PWA), or was opened from an android-app:// referrer;
 * - "seeker": Android and the device model (navigator.userAgentData, Chrome only) is a Solana phone;
 * - "web" otherwise. The webshell's WebView is recognised from its user agent on the server anyway.
 */
export const PLATFORM_HINT_SCRIPT = `(function(){try{var d=document,n=navigator,a=/android/i.test(n.userAgent);
var m=function(q){return window.matchMedia&&matchMedia(q).matches};
var app=a&&(m("(display-mode: fullscreen)")||m("(display-mode: standalone)")||d.referrer.indexOf("android-app://")===0);
var set=function(v){d.cookie="${PLATFORM_COOKIE}="+v+"; path=/; max-age=31536000; samesite=lax"+(location.protocol==="https:"?"; secure":"")};
set(app?"apk":"web");
var u=n.userAgentData;if(a&&u&&u.getHighEntropyValues){u.getHighEntropyValues(["model"]).then(function(h){if(/\\b(seeker|saga)\\b/i.test(h.model||""))set("seeker")},function(){})}
}catch(e){}})();`;
