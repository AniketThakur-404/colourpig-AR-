/**
 * Image-derived motion for the light-shade matte. Segmentation confidence is only used
 * to choose hair patches; a changing segmentation outline must never move the history.
 *
 * All coordinates, including frame UV, run top to bottom. This is a small, bounded
 * patch tracker, not a face-landmark model. It returns zero confidence on an ambiguous
 * match, a scene change or motion outside its search range, so callers can release
 * history instead of keeping a detached silhouette.
 */

interface Crop {
  x: number;
  y: number;
  size: number;
}

export interface MaskMotionInput {
  current: Float32Array;
  previous: Float32Array;
  side: number;
  currentRoi: Crop;
  previousRoi: Crop;
  frameWidth: number;
  frameHeight: number;
  hair: Float32Array;
  hairSide: number;
}

export interface MaskMotion {
  /** Column-major matrix: current full-frame UV -> previous full-frame UV. */
  transform: Float32Array;
  confidence: number;
  /** Mean patch intensity error in 0–255 luminance units. */
  residual: number;
  samples: number;
}

interface Match {
  x: number;
  y: number;
  px: number;
  py: number;
  error: number;
}

interface Similarity {
  a: number;
  b: number;
  tx: number;
  ty: number;
}

const identity = () => new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const OFFSETS = [-2, 0, 2] as const;
const MAX_FEATURES = 36;
const SEARCH = 10;
const INLIER = 1.15;

/** Outside an image is unknown; edge clamping would make false stationary matches. */
function sample(image: Float32Array, side: number, x: number, y: number): number {
  if (x < 0 || y < 0 || x >= side - 1 || y >= side - 1) return NaN;
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const i = iy * side + ix;
  return (image[i] * (1 - fx) + image[i + 1] * fx) * (1 - fy)
    + (image[i + side] * (1 - fx) + image[i + side + 1] * fx) * fy;
}

function plausible(model: Similarity): boolean {
  const scale = Math.hypot(model.a, model.b);
  return scale >= 0.8 && scale <= 1.25 && Math.abs(Math.atan2(model.b, model.a)) < 0.35;
}

function error2(model: Similarity, match: Match): number {
  const dx = model.a * match.x - model.b * match.y + model.tx - match.px;
  const dy = model.b * match.x + model.a * match.y + model.ty - match.py;
  return dx * dx + dy * dy;
}

function fit(matches: Match[]): Similarity | null {
  let x = 0, y = 0, px = 0, py = 0;
  for (const m of matches) {
    x += m.x; y += m.y; px += m.px; py += m.py;
  }
  const n = matches.length;
  if (n < 2) return null;
  x /= n; y /= n; px /= n; py /= n;
  let den = 0, real = 0, imag = 0;
  for (const m of matches) {
    const dx = m.x - x, dy = m.y - y;
    const dpx = m.px - px, dpy = m.py - py;
    den += dx * dx + dy * dy;
    real += dx * dpx + dy * dpy;
    imag += dx * dpy - dy * dpx;
  }
  if (den < 16) return null;
  const a = real / den, b = imag / den;
  return { a, b, tx: px - a * x + b * y, ty: py - b * x - a * y };
}

/** Kept pure so crop changes, scale, roll and failure cases can be tested offline. */
export function estimateMaskMotion(input: MaskMotionInput): MaskMotion {
  const { current, previous, side, currentRoi, previousRoi, frameWidth, frameHeight, hair, hairSide } = input;
  const failed = (residual = 255, samples = 0): MaskMotion => ({ transform: identity(), confidence: 0, residual, samples });
  if (![side, hairSide, currentRoi.x, currentRoi.y, currentRoi.size, previousRoi.x, previousRoi.y,
    previousRoi.size, frameWidth, frameHeight].every(Number.isFinite)
    || !Number.isInteger(side) || !Number.isInteger(hairSide)
    || side < 16 || current.length !== side * side || previous.length !== side * side
    || hair.length !== hairSide * hairSide || hairSide < 1 || currentRoi.size <= 0
    || previousRoi.size <= 0 || frameWidth <= 0 || frameHeight <= 0) return failed();

  const unit = currentRoi.size / side;
  const previousUnit = previousRoi.size / side;
  const ratio = unit / previousUnit;
  const baseX = (x: number) => (currentRoi.x + (x + 0.5) * unit - previousRoi.x) / previousUnit - 0.5;
  const baseY = (y: number) => (currentRoi.y + (y + 0.5) * unit - previousRoi.y) / previousUnit - 0.5;
  const support = (x: number, y: number) => {
    const mx = Math.min(hairSide - 1, Math.floor((x + 0.5) * hairSide / side));
    const my = Math.min(hairSide - 1, Math.floor((y + 0.5) * hairSide / side));
    return hair[my * hairSide + mx] > 0.1;
  };

  // Static evidence is separate from tracking failure. This also handles a smooth
  // stationary head with too few corners to fit a transform. Remove only a common
  // exposure offset; localized changes still prevent the static shortcut.
  const differences: number[] = [];
  for (let y = 3; y < side - 3; y += 3) {
    for (let x = 3; x < side - 3; x += 3) {
      if (!support(x, y)) continue;
      const value = sample(previous, side, baseX(x), baseY(y));
      const now = current[y * side + x];
      if (Number.isFinite(value) && Number.isFinite(now)) differences.push(now - value);
    }
  }
  if (differences.length < 16) return failed();
  const exposure = differences.reduce((sum, value) => sum + value, 0) / differences.length;
  const residuals = differences.map((value) => Math.abs(value - exposure)).sort((a, b) => a - b);
  const stillError = residuals.reduce((sum, value) => sum + value, 0) / residuals.length;
  if (Math.abs(exposure) < 12 && stillError < 1.25 && residuals[Math.floor(residuals.length * 0.9)] < 3) {
    return { transform: identity(), confidence: 0.9, residual: stillError, samples: differences.length };
  }

  // Pick a corner in each small cell, then cap work. The minimum structure-tensor
  // eigenvalue rejects a single straight strand which cannot locate motion along itself.
  const features: { x: number; y: number; score: number }[] = [];
  const cell = Math.max(6, Math.floor(side / 14));
  for (let cy = 4; cy < side - 4; cy += cell) {
    for (let cx = 4; cx < side - 4; cx += cell) {
      let best = { x: 0, y: 0, score: 20 };
      for (let y = cy; y < Math.min(cy + cell, side - 4); y += 2) {
        for (let x = cx; x < Math.min(cx + cell, side - 4); x += 2) {
          if (!support(x, y)) continue;
          let xx = 0, yy = 0, xy = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const i = (y + dy) * side + x + dx;
              const gx = (current[i + 1] - current[i - 1]) * 0.5;
              const gy = (current[i + side] - current[i - side]) * 0.5;
              xx += gx * gx; yy += gy * gy; xy += gx * gy;
            }
          }
          const score = (xx + yy - Math.sqrt((xx - yy) ** 2 + 4 * xy * xy)) / 18;
          if (score > best.score) best = { x, y, score };
        }
      }
      if (best.score > 20) features.push(best);
    }
  }
  features.sort((a, b) => b.score - a.score);
  const matches: Match[] = [];
  for (const feature of features.slice(0, MAX_FEATURES)) {
    const { x, y } = feature;
    const patch: number[] = [];
    for (const dy of OFFSETS) for (const dx of OFFSETS) patch.push(current[(y + dy) * side + x + dx]);
    const mean = patch.reduce((sum, value) => sum + value, 0) / patch.length;
    for (let i = 0; i < patch.length; i++) patch[i] -= mean;
    const variance = patch.reduce((sum, value) => sum + value * value, 0) / patch.length;
    if (variance < 35) continue;
    const bx = baseX(x), by = baseY(y);
    const scoreAt = (px: number, py: number) => {
      if (px < 2 * ratio || py < 2 * ratio || px >= side - 1 - 2 * ratio || py >= side - 1 - 2 * ratio) return Infinity;
      let sum = 0, squared = 0, i = 0;
      for (const dy of OFFSETS) {
        for (const dx of OFFSETS) {
          const delta = sample(previous, side, px + dx * ratio, py + dy * ratio) - patch[i++];
          sum += delta; squared += delta * delta;
        }
      }
      return Math.max(0, squared / patch.length - (sum / patch.length) ** 2);
    };
    let bestX = bx, bestY = by, best = scoreAt(bx, by);
    const candidates: { x: number; y: number; score: number }[] = [];
    for (let dy = -SEARCH; dy <= SEARCH; dy += 2) {
      for (let dx = -SEARCH; dx <= SEARCH; dx += 2) {
        const score = scoreAt(bx + dx, by + dy);
        candidates.push({ x: bx + dx, y: by + dy, score });
        if (score < best) { best = score; bestX = bx + dx; bestY = by + dy; }
      }
    }
    // Refine several coarse candidates. The true match may lie on an odd pixel,
    // between two coarse samples; refining only the winning coarse cell can lock
    // onto an unrelated strand with a deceptively good nine-sample score.
    candidates.sort((one, two) => one.score - two.score);
    for (const candidate of candidates.slice(0, 4)) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const px = candidate.x + dx, py = candidate.y + dy;
          const score = scoreAt(px, py);
          if (score < best) { best = score; bestX = px; bestY = py; }
        }
      }
    }
    // Subpixel refinement around a fixed best location at each level.
    for (const step of [1, 0.5, 0.25]) {
      const ox = bestX, oy = bestY;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const px = ox + dx * step, py = oy + dy * step;
          const score = scoreAt(px, py);
          if (score < best) { best = score; bestX = px; bestY = py; }
        }
      }
    }
    let alternative = Infinity;
    for (const candidate of candidates) {
      if (Math.hypot(candidate.x - bestX, candidate.y - bestY) > 3) alternative = Math.min(alternative, candidate.score);
    }
    // Reject repeated texture and patches that no longer resemble the previous image.
    if (!Number.isFinite(best) || best > 144 || best > variance * 0.35
      || alternative < best * 1.3 + 4 || Math.hypot(bestX - bx, bestY - by) > SEARCH + 1) continue;
    matches.push({
      x, y,
      px: (previousRoi.x + (bestX + 0.5) * previousUnit - currentRoi.x) / unit - 0.5,
      py: (previousRoi.y + (bestY + 0.5) * previousUnit - currentRoi.y) / unit - 0.5,
      error: Math.sqrt(best),
    });
  }
  if (matches.length < 5) return failed(stillError, matches.length);

  // Deterministic consensus: an occluding hand or a mismatched strand cannot drag the
  // whole mask. Fit translation, scale and roll together; do not smooth the transform
  // itself, which would introduce lag behind a genuinely moving head.
  let inliers: Match[] = [];
  let bestError = Infinity;
  for (let i = 0; i < matches.length; i++) {
    for (let j = i + 1; j < matches.length; j++) {
      const one = matches[i], two = matches[j];
      if (Math.hypot(one.x - two.x, one.y - two.y) < 12) continue;
      const model = fit([one, two]);
      if (!model || !plausible(model)) continue;
      const agree = matches.filter((match) => error2(model, match) <= INLIER * INLIER);
      const error = agree.reduce((sum, match) => sum + error2(model, match), 0);
      if (agree.length > inliers.length || (agree.length === inliers.length && error < bestError)) {
        inliers = agree; bestError = error;
      }
    }
  }
  if (inliers.length < 5 || inliers.length < matches.length * 0.55) return failed(stillError, matches.length);
  let model = fit(inliers);
  if (!model || !plausible(model)) return failed(stillError, matches.length);
  inliers = matches.filter((match) => error2(model!, match) <= INLIER * INLIER);
  model = fit(inliers);
  if (!model || !plausible(model)) return failed(stillError, matches.length);
  const spatialError = Math.sqrt(inliers.reduce((sum, match) => sum + error2(model!, match), 0) / inliers.length);
  const residual = inliers.reduce((sum, match) => sum + match.error, 0) / inliers.length;
  const xs = inliers.map((match) => match.x), ys = inliers.map((match) => match.y);
  const spread = Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  if (spread < 16 || spatialError > 0.9) return failed(residual, inliers.length);

  const { a, b, tx, ty } = model;
  const offsetX = currentRoi.x - a * currentRoi.x + b * currentRoi.y + unit * (tx + 0.5 - 0.5 * a + 0.5 * b);
  const offsetY = currentRoi.y - b * currentRoi.x - a * currentRoi.y + unit * (ty + 0.5 - 0.5 * b - 0.5 * a);
  const confidence = clamp01(inliers.length / 12) * clamp01(inliers.length / matches.length)
    * clamp01(1 - spatialError / 2) * clamp01(1 - residual / 20);
  return {
    transform: new Float32Array([
      a, b * frameWidth / frameHeight, 0,
      -b * frameHeight / frameWidth, a, 0,
      offsetX / frameWidth, offsetY / frameHeight, 1,
    ]),
    confidence,
    residual,
    samples: inliers.length,
  };
}
