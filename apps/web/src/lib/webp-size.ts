/**
 * Width × height of a WebP file from its header (VP8 lossy, VP8L lossless or VP8X extended) — for the art tests
 * (lib/hex-art.test.ts, game/yard-art.test.ts) that hold the code's sizes and aspects to the files. Node only.
 */
import { readFileSync } from "node:fs";

export function webpSize(path: string): { w: number; h: number } {
  const b = readFileSync(path);
  if (b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WEBP") throw new Error(`${path}: not a WebP`);
  const chunk = b.toString("ascii", 12, 16);
  if (chunk === "VP8X") return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
  if (chunk === "VP8L") {
    const v = b.readUInt32LE(21);
    return { w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 };
  }
  if (chunk !== "VP8 ") throw new Error(`${path}: unknown WebP chunk ${chunk}`);
  return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
}

/** Whether a WebP carries an alpha channel (the VP8X header's alpha flag; plain VP8 never does, VP8L may). */
export function webpHasAlpha(path: string): boolean {
  const b = readFileSync(path);
  const chunk = b.toString("ascii", 12, 16);
  if (chunk === "VP8X") return (b[20]! & 0x10) !== 0;
  if (chunk === "VP8L") return ((b.readUInt32LE(21) >>> 28) & 1) === 1;
  return false;
}
