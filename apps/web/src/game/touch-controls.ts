/**
 * Touch twin-stick controls for phones (prototype): a floating move stick on the left half, a
 * floating aim stick on the right half that fires past FIRE_AT, and round buttons for roll,
 * reload, interact, weapon swap, heal, inventory and map. Plain DOM over the canvas with
 * pointer capture and touch-action: none, so the browser never scrolls, zooms or delays a tap.
 * Input goes into InputController, which the fixed-rate input loop samples as usual.
 */

import type { HealKind } from "@extract/shared";
import type { InputController } from "./input";

export interface TouchActions {
  interact(): void;
  reload(): void;
  toggleSlot(): void;
  heal(kind: HealKind): void;
  toggleInventory?(): void;
  toggleMap?(): void;
}

/** Stick travel in CSS px for full deflection. */
const STICK_RADIUS = 56;
/** Aim stick: aim from this deflection, fire from FIRE_AT. */
const AIM_FROM = 0.2;
const FIRE_AT = 0.55;

/** Phones and tablets (coarse pointer), or ?touch=1 for testing on a desktop. */
export function shouldUseTouch(): boolean {
  if (typeof window === "undefined") return false;
  if (new URLSearchParams(window.location.search).get("touch") === "1") return true;
  return window.matchMedia?.("(pointer: coarse)").matches ?? false;
}

interface Stick {
  zone: HTMLDivElement;
  base: HTMLDivElement;
  knob: HTMLDivElement;
  pointerId: number | null;
  ox: number;
  oy: number;
}

export class TouchControls {
  private root: HTMLDivElement | null = null;
  private move: Stick | null = null;
  private aim: Stick | null = null;
  /** Called with the event timestamp of every stick or button press (perf overlay). */
  onPress: ((t: number) => void) | null = null;

  constructor(
    private readonly mount: HTMLElement,
    private readonly input: InputController,
    private readonly actions: TouchActions,
  ) {}

  attach(): void {
    if (this.root) return;
    const root = el("div", {
      position: "absolute",
      inset: "0",
      pointerEvents: "none",
      zIndex: "30",
      userSelect: "none",
      webkitUserSelect: "none",
    });
    if (getComputedStyle(this.mount).position === "static") this.mount.style.position = "relative";
    this.move = this.makeStick(root, { left: "0", bottom: "0", width: "45%", height: "75%" }, "rgba(255,255,255,0.18)");
    this.aim = this.makeStick(root, { right: "0", bottom: "0", width: "45%", height: "75%" }, "rgba(255,90,90,0.22)");
    this.bindStick(this.move, (x, y) => this.input.setTouchMove({ x, y }), () => this.input.setTouchMove(null));
    this.bindStick(
      this.aim,
      (x, y) => {
        const len = Math.hypot(x, y);
        this.input.setTouchAim(len >= AIM_FROM ? Math.atan2(y, x) : null, len >= FIRE_AT);
      },
      () => this.input.setTouchAim(null, false),
    );

    const a = this.actions;
    const buttons: Array<[string, Partial<CSSStyleDeclaration>, number, () => void]> = [
      // One row just above the HUD's bottom bar (weapon slots) on the right, thumb-sized.
      ["ROLL", { right: "14px", bottom: "27%" }, 68, () => this.input.pressRoll()],
      ["USE", { right: "90px", bottom: "27%" }, 56, () => a.interact()],
      ["R", { right: "154px", bottom: "27%" }, 48, () => a.reload()],
      ["⇄", { right: "210px", bottom: "27%" }, 48, () => a.toggleSlot()],
      // Left: heal above the bar, bag and map mid-height.
      ["+", { left: "14px", bottom: "27%" }, 52, () => a.heal("bandage")],
      ["BAG", { left: "14px", top: "36%" }, 46, () => a.toggleInventory?.()],
      ["MAP", { left: "68px", top: "36%" }, 46, () => a.toggleMap?.()],
    ];
    for (const [label, pos, size, fn] of buttons) root.appendChild(this.makeButton(label, pos, size, fn));

    this.mount.appendChild(root);
    this.root = root;
  }

  detach(): void {
    this.root?.remove();
    this.root = null;
    this.input.setTouchMove(null);
    this.input.setTouchAim(null, false);
  }

  private makeStick(root: HTMLDivElement, pos: Partial<CSSStyleDeclaration>, tint: string): Stick {
    const zone = el("div", { position: "absolute", pointerEvents: "auto", touchAction: "none", ...pos });
    const base = el("div", {
      position: "absolute",
      width: `${STICK_RADIUS * 2}px`,
      height: `${STICK_RADIUS * 2}px`,
      marginLeft: `${-STICK_RADIUS}px`,
      marginTop: `${-STICK_RADIUS}px`,
      borderRadius: "50%",
      border: "3px solid rgba(0,0,0,0.6)",
      background: tint,
      display: "none",
    });
    const knob = el("div", {
      position: "absolute",
      width: "52px",
      height: "52px",
      marginLeft: "-26px",
      marginTop: "-26px",
      borderRadius: "50%",
      border: "3px solid #000",
      background: "rgba(255,255,255,0.85)",
      display: "none",
    });
    zone.append(base, knob);
    root.appendChild(zone);
    return { zone, base, knob, pointerId: null, ox: 0, oy: 0 };
  }

  private bindStick(s: Stick, onMove: (x: number, y: number) => void, onEnd: () => void): void {
    const place = (node: HTMLDivElement, x: number, y: number) => {
      node.style.left = `${x}px`;
      node.style.top = `${y}px`;
      node.style.display = "block";
    };
    s.zone.addEventListener("pointerdown", (e) => {
      if (s.pointerId !== null) return;
      e.preventDefault();
      try {
        s.zone.setPointerCapture(e.pointerId);
      } catch {
        /* synthetic or already-released pointer: moves still arrive while the finger stays in the zone */
      }
      s.pointerId = e.pointerId;
      const r = s.zone.getBoundingClientRect();
      s.ox = e.clientX - r.left;
      s.oy = e.clientY - r.top;
      place(s.base, s.ox, s.oy);
      place(s.knob, s.ox, s.oy);
      this.onPress?.(e.timeStamp);
      onMove(0, 0);
    });
    s.zone.addEventListener("pointermove", (e) => {
      if (e.pointerId !== s.pointerId) return;
      const r = s.zone.getBoundingClientRect();
      let dx = e.clientX - r.left - s.ox;
      let dy = e.clientY - r.top - s.oy;
      const len = Math.hypot(dx, dy);
      if (len > STICK_RADIUS) {
        dx = (dx / len) * STICK_RADIUS;
        dy = (dy / len) * STICK_RADIUS;
      }
      place(s.knob, s.ox + dx, s.oy + dy);
      onMove(dx / STICK_RADIUS, dy / STICK_RADIUS);
    });
    const end = (e: PointerEvent) => {
      if (e.pointerId !== s.pointerId) return;
      s.pointerId = null;
      s.base.style.display = "none";
      s.knob.style.display = "none";
      onEnd();
    };
    s.zone.addEventListener("pointerup", end);
    s.zone.addEventListener("pointercancel", end);
  }

  private makeButton(label: string, pos: Partial<CSSStyleDeclaration>, size: number, fn: () => void): HTMLDivElement {
    const b = el("div", {
      position: "absolute",
      width: `${size}px`,
      height: `${size}px`,
      borderRadius: "50%",
      border: "3px solid #000",
      background: "rgba(22,27,40,0.78)",
      color: "#fff",
      display: "grid",
      placeItems: "center",
      font: `${size > 60 ? 16 : 13}px var(--font-luckiest-guy), sans-serif`,
      letterSpacing: "0.05em",
      pointerEvents: "auto",
      touchAction: "none",
      boxShadow: "0 3px 0 #000",
      zIndex: "1",
      ...pos,
    });
    b.textContent = label;
    b.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      b.style.background = "rgba(190,255,80,0.9)";
      b.style.color = "#000";
      this.onPress?.(e.timeStamp);
      fn();
    });
    const up = () => {
      b.style.background = "rgba(22,27,40,0.78)";
      b.style.color = "#fff";
    };
    b.addEventListener("pointerup", up);
    b.addEventListener("pointercancel", up);
    b.addEventListener("pointerleave", up);
    return b;
  }
}

/**
 * FPS, p95 frame time and touch→next-frame delay, top left. Shown with the touch controls and
 * on ?perf=1. The delay is from the input event to the start of the next animation frame, i.e.
 * the part of the latency the browser adds before the game can react (display scan-out not
 * included).
 */
export class PerfOverlay {
  private el: HTMLDivElement | null = null;
  private raf = 0;
  private last = 0;
  private frames: number[] = [];
  private lat: number[] = [];
  private pending: number | null = null;
  private shownAt = 0;

  constructor(private readonly mount: HTMLElement) {}

  attach(): void {
    if (this.el) return;
    this.el = el("div", {
      position: "absolute",
      left: "8px",
      top: "60px",
      zIndex: "40",
      padding: "4px 8px",
      borderRadius: "8px",
      background: "rgba(0,0,0,0.6)",
      color: "#bdfc4f",
      font: "11px ui-monospace, monospace",
      pointerEvents: "none",
      whiteSpace: "pre",
    });
    this.mount.appendChild(this.el);
    const loop = (t: number) => {
      if (this.last) this.frames.push(t - this.last);
      if (this.frames.length > 120) this.frames.shift();
      this.last = t;
      if (this.pending !== null) {
        this.lat.push(Math.max(0, t - this.pending));
        if (this.lat.length > 40) this.lat.shift();
        this.pending = null;
      }
      if (t - this.shownAt > 500) {
        this.shownAt = t;
        this.render();
      }
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  /** Event timestamp of a touch (same clock as requestAnimationFrame). */
  markInput(t: number): void {
    this.pending = t;
  }

  detach(): void {
    cancelAnimationFrame(this.raf);
    this.el?.remove();
    this.el = null;
  }

  private render(): void {
    if (!this.el || this.frames.length < 2) return;
    const avg = this.frames.reduce((a, b) => a + b, 0) / this.frames.length;
    const p95 = pct(this.frames, 0.95);
    const lat = this.lat.length ? `${Math.round(this.lat.reduce((a, b) => a + b, 0) / this.lat.length)} / ${Math.round(pct(this.lat, 0.95))} ms` : "—";
    this.el.textContent = `FPS ${Math.round(1000 / avg)}  frame p95 ${p95.toFixed(1)} ms\ntouch→frame avg/p95 ${lat}`;
  }
}

function pct(a: number[], q: number): number {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? 0;
}

function el(tag: "div", style: Partial<CSSStyleDeclaration>): HTMLDivElement {
  const node = document.createElement(tag);
  Object.assign(node.style, style);
  return node;
}
