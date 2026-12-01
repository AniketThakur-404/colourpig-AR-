/**
 * Stability check for the hair try-on on video (development only, used by /try-on-test).
 *
 * Fed every drawn frame by the engine's probe (TryOnProbeFrame), it measures on the hair:
 *  - jitter: mean frame-to-frame change of the drawn coverage where the picture itself did not
 *    change (0–1 per pixel);
 *  - edge distance: mean distance, in picture pixels, between the edge of the drawn coverage and
 *    the edge of the model's own mask for the same frame, both ways. Reported separately for
 *    frames where the head moves ("lag") and frames where it is still ("offset"): the still
 *    figure is the deliberate difference (edge refinement, skin pull-back), and lag shows as
 *    the moving figure rising above it;
 *  - missed hair: share of pixels the model scores above 0.5 that are drawn under 0.5;
 *  - leak: of the pixels near the hair that the model scores under 0.1, the share drawn over 0.1
 *    and their mean coverage.
 */

import type { TryOnProbeFrame } from "@/lib/ar/hair-try-on-engine";

const MASK = 256;
/** Frames skipped at the start while the colour fades in */
const WARM_UP = 20;
/** Picture brightness change (0–1) under which a pixel counts as still */
const STILL = 0.015;
/** ...and over which it counts as moving */
const MOVING = 0.04;
/** Share of the hair that must be moving for the frame to count as a moving frame */
const MOVING_SHARE = 0.08;
/** How far from the hair (picture pixels) the leak check looks */
const LEAK_BAND = 24;
/** Edge distances are capped here (picture pixels), so one stray patch can't dominate */
const EDGE_CAP = 60;

export interface StabilityReport {
  frames: number;
  movingFrames: number;
  /** Mean |Δ coverage| on still hair pixels, × 1000 */
  jitter: number;
  /** Mean edge distance (picture px) on moving frames */
  lag: number;
  /** 90th percentile of the drawn edge's distance from the model's edge (picture px), on moving frames: the worst places */
  lag90: number;
  /** Mean edge distance (picture px) on still frames */
  offset: number;
  /** Share of model hair (> 0.5) drawn under 0.5, % */
  missed: number;
  /** Share of near-hair non-hair (model < 0.1) drawn over 0.1, % */
  leak: number;
  /** Mean coverage on those pixels, % */
  leakMean: number;
}

/** Two-pass chamfer distance (1, √2) to the nearest set pixel, in pixels. */
function distanceTo(set: Uint8Array, width: number, height: number, out: Float32Array) {
  const far = 1e6;
  for (let i = 0; i < set.length; i++) out[i] = set[i] ? 0 : far;
  const d1 = 1;
  const d2 = Math.SQRT2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      let v = out[i];
      if (x > 0) v = Math.min(v, out[i - 1] + d1);
      if (y > 0) {
        v = Math.min(v, out[i - width] + d1);
        if (x > 0) v = Math.min(v, out[i - width - 1] + d2);
        if (x < width - 1) v = Math.min(v, out[i - width + 1] + d2);
      }
      out[i] = v;
    }
  }
  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const i = y * width + x;
      let v = out[i];
      if (x < width - 1) v = Math.min(v, out[i + 1] + d1);
      if (y < height - 1) {
        v = Math.min(v, out[i + width] + d1);
        if (x < width - 1) v = Math.min(v, out[i + width + 1] + d2);
        if (x > 0) v = Math.min(v, out[i + width - 1] + d2);
      }
      out[i] = v;
    }
  }
}

/** Marks pixels at or above 0.5 that touch one below it (4-neighbours). */
function edgeOf(values: Float32Array, width: number, height: number, out: Uint8Array) {
  out.fill(0);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      if (values[i] < 0.5) continue;
      if (values[i - 1] < 0.5 || values[i + 1] < 0.5 || values[i - width] < 0.5 || values[i + width] < 0.5) out[i] = 1;
    }
  }
}

export class StabilityMeter {
  private width = 0;
  private height = 0;
  private cover = new Float32Array(0);
  private luma = new Float32Array(0);
  private raw = new Float32Array(0);
  private prevCover = new Float32Array(0);
  private prevLuma = new Float32Array(0);
  private coverEdge = new Uint8Array(0);
  private rawEdge = new Uint8Array(0);
  private rawHair = new Uint8Array(0);
  private toCoverEdge = new Float32Array(0);
  private toRawEdge = new Float32Array(0);
  private toRawHair = new Float32Array(0);
  private seen = 0;

  private sums = { frames: 0, moving: 0, jitter: 0, jitterN: 0, lag: 0, lag90: 0, offset: 0, stillFrames: 0, missed: 0, missedN: 0, leak: 0, leakSum: 0, leakN: 0 };

  private stored: TryOnProbeFrame[] = [];

  /**
   * Keeps a copy of the frame; the measuring happens in report(), after the video, so the
   * check doesn't slow the frames it measures. (About 0.4 MB a frame.)
   */
  add(frame: TryOnProbeFrame) {
    const pixels = new Uint8Array(frame.width * frame.height * 4);
    pixels.set(frame.pixels);
    this.stored.push({ ...frame, pixels, raw: Float32Array.from(frame.raw), roi: { ...frame.roi } });
  }

  private analyse(frame: TryOnProbeFrame) {
    const { width, height, pixels, raw, roi, frameWidth, frameHeight } = frame;
    const n = width * height;
    if (width !== this.width || height !== this.height) {
      this.width = width;
      this.height = height;
      for (const key of ["cover", "luma", "raw", "prevCover", "prevLuma", "toCoverEdge", "toRawEdge", "toRawHair"] as const) {
        this[key] = new Float32Array(n);
      }
      this.coverEdge = new Uint8Array(n);
      this.rawEdge = new Uint8Array(n);
      this.rawHair = new Uint8Array(n);
      this.seen = 0;
    }
    const { cover, luma } = this;
    const rawHere = this.raw;
    // Rows arrive bottom-up; the model's mask is in crop coordinates
    for (let y = 0; y < height; y++) {
      const fy = ((y + 0.5) / height) * frameHeight;
      const my = Math.floor(((fy - roi.y) / roi.size) * MASK);
      const row = (height - 1 - y) * width * 4;
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        cover[i] = pixels[row + x * 4] / 255;
        luma[i] = pixels[row + x * 4 + 1] / 255;
        const fx = ((x + 0.5) / width) * frameWidth;
        const mx = Math.floor(((fx - roi.x) / roi.size) * MASK);
        rawHere[i] = mx >= 0 && mx < MASK && my >= 0 && my < MASK ? raw[my * MASK + mx] : 0;
      }
    }

    const scale = frameWidth / width; // picture pixels per probe pixel
    if (++this.seen > WARM_UP) {
      const s = this.sums;
      s.frames++;
      // Moving frame? Share of the hair whose picture changed clearly
      let hairish = 0;
      let moved = 0;
      let jitter = 0;
      let jitterN = 0;
      for (let i = 0; i < n; i++) {
        const isHair = rawHere[i] > 0.5 || cover[i] > 0.5 || this.prevCover[i] > 0.5;
        if (!isHair) continue;
        hairish++;
        const change = Math.abs(luma[i] - this.prevLuma[i]);
        if (change > MOVING) moved++;
        if (change < STILL) {
          jitter += Math.abs(cover[i] - this.prevCover[i]);
          jitterN++;
        }
      }
      s.jitter += jitter;
      s.jitterN += jitterN;
      const moving = hairish > 0 && moved / hairish > MOVING_SHARE;

      // Edge distance, both ways
      edgeOf(cover, width, height, this.coverEdge);
      edgeOf(rawHere, width, height, this.rawEdge);
      distanceTo(this.coverEdge, width, height, this.toCoverEdge);
      distanceTo(this.rawEdge, width, height, this.toRawEdge);
      let a = 0;
      let an = 0;
      const far: number[] = [];
      let b = 0;
      let bn = 0;
      const cap = EDGE_CAP / scale;
      for (let i = 0; i < n; i++) {
        if (this.coverEdge[i]) {
          a += Math.min(this.toRawEdge[i], cap);
          an++;
          far.push(Math.min(this.toRawEdge[i], cap));
        }
        if (this.rawEdge[i]) {
          b += Math.min(this.toCoverEdge[i], cap);
          bn++;
        }
      }
      if (an && bn) {
        const distance = ((a / an + b / bn) / 2) * scale;
        if (moving) {
          s.moving++;
          s.lag += distance;
          far.sort((x, y) => x - y);
          s.lag90 += far[Math.floor(far.length * 0.9)] * scale;
        } else {
          s.stillFrames++;
          s.offset += distance;
        }
      }

      // Missed hair and leak
      for (let i = 0; i < n; i++) this.rawHair[i] = rawHere[i] > 0.5 ? 1 : 0;
      distanceTo(this.rawHair, width, height, this.toRawHair);
      const band = LEAK_BAND / scale;
      for (let i = 0; i < n; i++) {
        if (rawHere[i] > 0.5) {
          s.missedN++;
          if (cover[i] < 0.5) s.missed++;
        } else if (rawHere[i] < 0.1 && this.toRawHair[i] <= band) {
          s.leakN++;
          s.leakSum += cover[i];
          if (cover[i] > 0.1) s.leak++;
        }
      }
    }
    this.prevCover.set(cover);
    this.prevLuma.set(luma);
  }

  report(): StabilityReport {
    for (const frame of this.stored) this.analyse(frame);
    this.stored = [];
    const s = this.sums;
    return {
      frames: s.frames,
      movingFrames: s.moving,
      jitter: s.jitterN ? (s.jitter / s.jitterN) * 1000 : 0,
      lag: s.moving ? s.lag / s.moving : 0,
      lag90: s.moving ? s.lag90 / s.moving : 0,
      offset: s.stillFrames ? s.offset / s.stillFrames : 0,
      missed: s.missedN ? (s.missed / s.missedN) * 100 : 0,
      leak: s.leakN ? (s.leak / s.leakN) * 100 : 0,
      leakMean: s.leakN ? (s.leakSum / s.leakN) * 100 : 0,
    };
  }
}
