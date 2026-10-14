// WP-6 (docs/HEX_BENCH.md §1.2.2): CPU slowdown of whole processes by SIGSTOP / SIGCONT, a stand-in for a
// slow phone CPU that — unlike CDP Emulation.setCPUThrottlingRate, which slows the page's main thread only —
// slows every thread of the process alike: the page's main thread AND its Web Worker (same renderer process
// in Chromium, same WebContent process in WebKit). The process runs ~`run_us`, then stands until the
// measured totals give the rate R = (run + stop) / run (e.g. 1 000 µs running, ~5 000 µs stopped = 6×):
// sleeps overshoot, so each stop is sized from the totals so far, not fixed. Wall-clock time inside the page
// grows by R, the way CDP throttling makes it grow.
//
//   cc -O2 -o scripts/bench/out/duty scripts/bench/duty.c        (run-browser.mjs does this)
//   duty <run_us> <rate> <pid> [<pid> ...]
//
// Ends on SIGTERM / SIGINT / SIGHUP or when no pid is left, always with every pid continued. Prints on exit:
// `duty cycles N run_ms R stop_ms S rate X` — the achieved rate from the measured slices.
#include <errno.h>
#include <mach/mach_time.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

static volatile sig_atomic_t done = 0;
static void on_signal(int s) {
  (void)s;
  done = 1;
}

static double now_ms(void) {
  static mach_timebase_info_data_t tb;
  if (tb.denom == 0) mach_timebase_info(&tb);
  return (double)mach_absolute_time() * tb.numer / tb.denom / 1e6;
}

static void sleep_us(long us) {
  struct timespec ts = {us / 1000000, (us % 1000000) * 1000};
  while (!done && nanosleep(&ts, &ts) == -1 && errno == EINTR) {
  }
}

/** Signals every live pid; returns how many are still there. */
static int signal_all(int *pids, int n, int sig) {
  int alive = 0;
  for (int i = 0; i < n; i++) {
    if (pids[i] <= 0) continue;
    if (kill(pids[i], sig) == 0) alive++;
    else if (errno == ESRCH) pids[i] = 0;
  }
  return alive;
}

int main(int argc, char **argv) {
  if (argc < 4) {
    fprintf(stderr, "usage: duty <run_us> <rate> <pid> [<pid> ...]\n");
    return 2;
  }
  long run_us = atol(argv[1]);
  double rate = atof(argv[2]);
  if (run_us < 100 || rate < 1) {
    fprintf(stderr, "duty: run_us >= 100, rate >= 1\n");
    return 2;
  }
  int n = argc - 3;
  int *pids = calloc((size_t)n, sizeof(int));
  for (int i = 0; i < n; i++) pids[i] = atoi(argv[3 + i]);
  signal(SIGTERM, on_signal);
  signal(SIGINT, on_signal);
  signal(SIGHUP, on_signal);
  double run_ms = 0, stop_ms = 0;
  long cycles = 0;
  while (!done) {
    double t0 = now_ms();
    if (signal_all(pids, n, SIGCONT) == 0) break;
    sleep_us(run_us);
    double t1 = now_ms();
    run_ms += t1 - t0;
    if (done || rate == 1) {
      cycles++;
      continue;
    }
    // Stop for what the totals still owe, within 0.5–2× of the nominal slice.
    double nominal = run_us * (rate - 1) / 1000.0;
    double owe = (run_ms * (rate - 1)) - stop_ms;
    if (owe < nominal * 0.5) owe = nominal * 0.5;
    if (owe > nominal * 2) owe = nominal * 2;
    signal_all(pids, n, SIGSTOP);
    sleep_us((long)(owe * 1000));
    stop_ms += now_ms() - t1;
    cycles++;
  }
  signal_all(pids, n, SIGCONT);
  printf("duty cycles %ld run_ms %.0f stop_ms %.0f rate %.2f\n", cycles, run_ms, stop_ms, run_ms > 0 ? (run_ms + stop_ms) / run_ms : 0);
  fflush(stdout);
  return 0;
}
