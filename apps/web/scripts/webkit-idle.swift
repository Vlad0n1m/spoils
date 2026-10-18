// ART-finish (docs/HEX_WORLD_PLAN.md, ART-finish «Замер на телефоне», §5 п. 721): the lobby at rest in WebKit — the
// engine of Safari — where art-bench.mjs measures Chromium. One WKWebView window (844 × 390) on a lobby URL (a
// production build: `next build && next start`, `/play?world=mock`); after 8 s it sets up the mode, reads the rAF
// rate, then the WebContent process's CPU time over the window (`ps`), prints one line and quits. Modes:
//   rest  as shipped (the hero breathes);
//   io    + an IntersectionObserver on every link and button — what a prefetching next/link adds; in Chromium this
//         makes a frame each vsync while the hero breathes;
//   calm  the hero's breathing stopped;
//   spin  the positive control: a restyle in a rAF loop, a frame each vsync for real.
// 19.10 on macOS 26.6 (screen locked; occlusion detection off, rAF ~61 Hz): rest 0.9–2.0 %, io 0.9 %, calm
// 0.7–2.2 %, spin 16.6 % — WebKit does not render a frame each vsync for observers during the hero's composited
// animation. A Mac, not an iPhone: iOS Safari shares WebCore, its hardware and compositor are its own.
//   swiftc -O apps/web/scripts/webkit-idle.swift -o /tmp/webkit-idle
//   /tmp/webkit-idle "http://127.0.0.1:3000/play?world=mock" rest 10
import Cocoa
import WebKit

let argv = CommandLine.arguments
let url = URL(string: argv[1])!
let mode = argv[2]
let seconds = Double(argv[3]) ?? 12

func cpuSeconds(_ pid: Int32) -> Double {
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/bin/ps")
  p.arguments = ["-o", "time=", "-p", String(pid)]
  let pipe = Pipe()
  p.standardOutput = pipe
  try? p.run()
  p.waitUntilExit()
  let s = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)!.trimmingCharacters(in: .whitespacesAndNewlines)
  // m:ss.cc
  let parts = s.split(separator: ":")
  guard parts.count == 2, let m = Double(parts[0]), let sec = Double(parts[1]) else { return -1 }
  return m * 60 + sec
}

class D: NSObject, NSApplicationDelegate, WKNavigationDelegate {
  var window: NSWindow!
  var web: WKWebView!
  func applicationDidFinishLaunching(_ n: Notification) {
    let cfg = WKWebViewConfiguration()
    cfg.userContentController.addUserScript(WKUserScript(source: "try { localStorage.setItem('spoils.coachDone', '1') } catch (e) {}", injectionTime: .atDocumentStart, forMainFrameOnly: true))
    web = WKWebView(frame: NSRect(x: 0, y: 0, width: 844, height: 390), configuration: cfg)
    // The screen may be locked or asleep (nobody at the Mac): treat the view as visible anyway (WebKit SPI).
    let sel = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
    if web.responds(to: sel) {
      typealias Fn = @convention(c) (AnyObject, Selector, Bool) -> Void
      unsafeBitCast(web.method(for: sel), to: Fn.self)(web, sel, false)
      print("occlusion detection off"); fflush(stdout)
    } else { print("no occlusion SPI"); fflush(stdout) }
    window = NSWindow(contentRect: NSRect(x: 60, y: 60, width: 844, height: 390), styleMask: [.titled], backing: .buffered, defer: false)
    window.title = "SPOILS idle check (closes itself)"
    window.contentView = web
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: false)
    web.navigationDelegate = self
    web.load(URLRequest(url: url))
    DispatchQueue.main.asyncAfter(deadline: .now() + 120) { print("TIMEOUT"); NSApp.terminate(nil) }
  }
  func webView(_ w: WKWebView, didFail nav: WKNavigation!, withError e: Error) { print("FAIL \(e)"); fflush(stdout) }
  func webView(_ w: WKWebView, didFailProvisionalNavigation nav: WKNavigation!, withError e: Error) { print("FAILPROV \(e)"); fflush(stdout) }
  func webView(_ w: WKWebView, didFinish nav: WKNavigation!) {
    print("loaded"); fflush(stdout)
    DispatchQueue.main.asyncAfter(deadline: .now() + 8) {
      let setup: String
      switch mode {
      case "io": setup = "window.__io = new IntersectionObserver(() => {}); document.querySelectorAll('a, button').forEach((e) => window.__io.observe(e));"
      case "spin": setup = "let k = 0; const f = () => { document.body.style.setProperty('--spin', String(k++ % 2)); document.body.offsetHeight; requestAnimationFrame(f); }; requestAnimationFrame(f);"
      case "calm": setup = "const st = document.createElement('style'); st.textContent = '.animate-hero-idle{animation:none!important}'; document.head.appendChild(st);"
      default: setup = ""
      }
      w.evaluateJavaScript(setup + " document.querySelectorAll('.animate-hero-idle').length") { r, err in
        print("setup \(String(describing: r)) \(String(describing: err)) visible=\(self.window.occlusionState.contains(.visible))"); fflush(stdout)
        w.callAsyncJavaScript("return await new Promise((res) => { let n = 0; const t0 = performance.now(); const f = (t) => { n++; if (t - t0 < 1000) requestAnimationFrame(f); else res(n); }; requestAnimationFrame(f); });", arguments: [:], in: nil, in: .page) { hz in
          let pid = (w.value(forKey: "_webProcessIdentifier") as? NSNumber)?.int32Value ?? -1
          DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
            let c0 = cpuSeconds(pid)
            let t0 = Date()
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds) {
              let c1 = cpuSeconds(pid)
              let wall = Date().timeIntervalSince(t0)
              let hzv = (try? hz.get()) as? NSNumber
              print(String(format: "%@ hero=%@ raf=%@Hz pid=%d webcontent_cpu=%.1f%% (%.2f s over %.1f s)", mode, "\(r ?? "?")", "\(hzv ?? -1)", pid, (c1 - c0) / wall * 100, c1 - c0, wall))
              fflush(stdout)
              NSApp.terminate(nil)
            }
          }
        }
      }
    }
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let d = D()
app.delegate = d
app.run()
