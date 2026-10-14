// WP-6 (docs/HEX_BENCH.md §5.1): the bench pages in WebKit — WKWebView, the engine of Safari and of every
// iOS browser — without Safari and without taking the screen. Safari stops rAF in a hidden tab, so a run in
// Safari needs a Mac nobody works at (15.10 one stalled). Here the page lives in a borderless, fully
// transparent window ordered behind every other window, never activated (no Dock icon, no focus), with
// WebKit's window-occlusion detection switched off: the page stays "visible" to itself while nobody sees it.
// This is macOS WebKit + JSC + WebGL over ANGLE/Metal on the Mac's GPU, not iOS: other GPU, other memory
// limits (no jetsam), no CPU throttling of its own (run-browser.mjs --duty adds one).
//
//   swiftc -O -o scripts/bench/out/webkit-host scripts/bench/webkit-host.swift   (run-browser.mjs does this)
//   webkit-host <url> [--width 412] [--height 915] [--seconds 2400] [--probe]
//
// stdout, one line each: `pid <WebContent pid>` after every committed navigation (for --duty), `gpupid <GPU
// process pid>` when WebKit tells it, `nav <url>`,
// `console <level> <frame url> <text>` for warnings and errors (all frames), `probe {json}` with --probe
// (visibility, rAF rate, WebGL renderer after 2 s; then exit). Exits after --seconds or on SIGTERM.
import Cocoa
import WebKit

let argv = CommandLine.arguments
func opt(_ name: String, _ def: String) -> String {
  if let i = argv.firstIndex(of: "--\(name)"), i + 1 < argv.count { return argv[i + 1] }
  return def
}
let startUrl: URL = {
  guard argv.count > 1, !argv[1].hasPrefix("--"), let u = URL(string: argv[1]) else {
    FileHandle.standardError.write("usage: webkit-host <url> [--width W] [--height H] [--seconds S] [--probe]\n".data(using: .utf8)!)
    exit(2)
  }
  return u
}()
let width = Double(opt("width", "412")) ?? 412
let height = Double(opt("height", "915")) ?? 915
let seconds = Double(opt("seconds", "2400")) ?? 2400
let probe = argv.contains("--probe")

/// One stdout line. Page text (console messages, URLs, errors) must never start a line of its own: the runner
/// reads `pid N` lines and SIGSTOPs that pid under --duty, so a console message with "\npid 123" in it
/// would stop an arbitrary process. Line breaks are escaped.
func say(_ s: String) {
  let line = s.replacingOccurrences(of: "\r", with: "\\r").replacingOccurrences(of: "\n", with: "\\n")
    .replacingOccurrences(of: "\u{2028}", with: "\\u2028").replacingOccurrences(of: "\u{2029}", with: "\\u2029")
  print(line)
  fflush(stdout)
}

/// Console warnings/errors and page errors of every frame (an opaque-origin sandboxed frame included).
let forwardScript = """
(() => {
  const post = (level, text) => {
    try { window.webkit.messageHandlers.bench.postMessage({ level, text: String(text).slice(0, 300), href: String(location.href).slice(0, 100) }); } catch (e) {}
  };
  for (const level of ["warn", "error"]) {
    const orig = console[level];
    console[level] = function (...a) { post(level, a.map(String).join(" ")); return orig.apply(this, a); };
  }
  addEventListener("error", (e) => post("pageerror", e.message));
  addEventListener("unhandledrejection", (e) => post("rejection", e.reason));
  document.addEventListener("visibilitychange", () => post("visibility", document.visibilityState));
})();
"""

final class Host: NSObject, WKNavigationDelegate, WKScriptMessageHandler, WKUIDelegate {
  let window: NSWindow
  let web: WKWebView

  override init() {
    let cfg = WKWebViewConfiguration()
    cfg.websiteDataStore = .nonPersistent()
    cfg.applicationNameForUserAgent = "SpoilsBenchWebKit/1"
    let ucc = WKUserContentController()
    ucc.addUserScript(WKUserScript(source: forwardScript, injectionTime: .atDocumentStart, forMainFrameOnly: false))
    cfg.userContentController = ucc
    web = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: height), configuration: cfg)
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: height), styleMask: [.borderless], backing: .buffered, defer: false)
    super.init()
    ucc.add(self, name: "bench")
    web.navigationDelegate = self
    web.uiDelegate = self
    // WKWebView SPI (WKWebViewPrivate.h, macOS 10.14.4+): without it, a window that nobody can see is an
    // occluded one, and WebKit then hides the page (rAF stops) exactly as in a background Safari tab.
    let sel = Selector(("_setWindowOcclusionDetectionEnabled:"))
    if web.responds(to: sel) {
      typealias SetBool = @convention(c) (AnyObject, Selector, Bool) -> Void
      unsafeBitCast(web.method(for: sel), to: SetBool.self)(web, sel, false)
      say("occlusion-detection off")
    } else {
      say("occlusion-detection SPI missing: the page may be throttled when hidden")
    }
    window.isReleasedWhenClosed = false
    window.ignoresMouseEvents = true
    window.alphaValue = 0
    window.hasShadow = false
    window.collectionBehavior = [.transient, .ignoresCycle, .fullScreenNone]
    window.contentView = web
    window.orderBack(nil)
  }

  func start() { web.load(URLRequest(url: startUrl)) }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    if let pid = webView.value(forKey: "_webProcessIdentifier") as? Int { say("pid \(pid)") }
    // The GPU process (WebGL, 2D canvas): its memory is where WebGL buffers and textures live.
    if webView.responds(to: Selector(("_gpuProcessIdentifier"))), let gpu = webView.value(forKey: "_gpuProcessIdentifier") as? Int, gpu > 0 {
      say("gpupid \(gpu)")
    }
    say("nav \(webView.url?.absoluteString.prefix(160) ?? "?")")
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    guard probe else { return }
    let js = """
    const t0 = performance.now(); let n = 0;
    await new Promise((ok) => { const f = () => { n++; if (performance.now() - t0 < 1000) requestAnimationFrame(f); else ok(); }; requestAnimationFrame(f); });
    const c = document.createElement("canvas"); const gl = c.getContext("webgl2") || c.getContext("webgl");
    const dbg = gl && gl.getExtension("WEBGL_debug_renderer_info");
    return JSON.stringify({ visibility: document.visibilityState, hidden: document.hidden, rafPerSec: n, ua: navigator.userAgent,
      webgl: gl ? (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) : null,
      webgl2: !!(gl && typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext),
      dpr: devicePixelRatio, inner: [innerWidth, innerHeight] });
    """
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
      webView.callAsyncJavaScript(js, arguments: [:], in: nil, in: .page) { result in
        switch result {
        case .success(let v): say("probe \(v)")
        case .failure(let e): say("probe-error \(e.localizedDescription)")
        }
        exit(0)
      }
    }
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { say("nav-error \(error.localizedDescription)") }
  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { say("nav-error \(error.localizedDescription)") }
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { say("webcontent-terminated") }

  func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let d = message.body as? [String: Any] else { return }
    say("console \(d["level"] ?? "?") \(d["href"] ?? "?") \(d["text"] ?? "")")
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let host = Host()
host.start()
signal(SIGTERM) { _ in exit(0) }
DispatchQueue.main.asyncAfter(deadline: .now() + seconds) {
  say("timeout \(Int(seconds)) s")
  exit(0)
}
app.run()
