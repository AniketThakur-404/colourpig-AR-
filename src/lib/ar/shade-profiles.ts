/**
 * How the hair try-on paints each shade.
 *
 * A head of hair is never one flat colour: it runs from deep, saturated
 * shadows between the strands to pale highlights where the light catches it.
 * Each shade is therefore described by seven tones, from the darkest 3% of
 * the hair up to the brightest 3%. Their colour comes from the brand's HEX
 * reference code for the shade (OFFICIAL_SHADES in data/shades.ts); how far
 * they spread from shadow to highlight was measured from the brand's own
 * on-model photo of that shade (public/images/results/model_shade_*.jpg).
 * The try-on lays those tones over the wearer's own light and shadow.
 *
 * A flat swatch is no use for this: it is lit evenly from the front, so it is
 * far brighter than the same shade worn, and painting hair with swatch tones
 * gives a flat, wig-like result.
 */

import { OFFICIAL_SHADES, swatchThumbnail, type ShadeProduct } from "@/data/shades";
import { oklchOf, rgbOfOklch, type OkLch } from "./oklab";

export type Rgb = [number, number, number];

export interface HairShadeProfile {
  /** "colour" replaces the hair's tone; "gloss" keeps it and only adds shine (No.0/0 Clear) */
  kind: "colour" | "gloss";
  /** Seven tones as worn, from deepest shadow to brightest highlight (sRGB, 0–1) */
  stops: Rgb[];
  /**
   * true: dye on real hair, laid over by colour transfer (see `natural` in hair-shaders.ts)
   * toward the swatch's colour. Unset: the shade's tones replace the hair's outright
   * (No.0/0 Clear's silver).
   */
  natural?: boolean;
  /** The swatch's mean colour in OKLab: lightness, chroma and hue (radians) */
  swatch?: OkLch;
  /**
   * Light shades only (No.7 and lighter): 1 = the dye blend lightens each strand in
   * proportion to its own lightness instead of by one fixed amount (see `natural` in
   * hair-shaders.ts). Unset for darker shades, whose blend is unchanged.
   */
  lighten?: number;
  /**
   * Light shades (No.7 and lighter): drawn by lightShade in hair-shaders.ts. The hair's
   * shadows, mids and highlights are mapped onto `stops` (the shade as worn) and its strand
   * detail is laid back on top. See buildLightLut in tone-curve.ts.
   */
  light?: boolean;
  /**
   * Light shades: extra strand detail, multiplying the tuning's lightDetail (unset = 1). The
   * detail is laid on above and below each strand's base, so the shade's colour is unchanged;
   * only how much of the hairstyle shows through it.
   */
  detail?: number;
  /**
   * Comparison only (page opened with ?oldLift): No.7, No.8, No.9 drawn by the earlier
   * liftToShade in hair-shaders.ts, which lifts the hair onto `liftRgb` (the shade's HEX
   * reference colour, sRGB 0–1) in linear light.
   */
  lift?: boolean;
  liftRgb?: Rgb;
}

/** ?oldLift in the address: draw No.7–9 the earlier way, for side-by-side comparison */
const OLD_LIFT = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("oldLift");

/** The shades drawn by liftToShade under ?oldLift */
const LIFT_SHADES = ["shade-7", "shade-8", "shade-9"];

/** Swatch lightness (OKLab L) from which a shade counts as light: No.7 is 0.65, No.6 0.56 */
const LIGHT_SWATCH_L = 0.6;

/** The `lighten` setting for a dye shade with this swatch colour */
const lightenFor = (swatch: OkLch) => (swatch.L >= LIGHT_SWATCH_L ? 0.6 : undefined);

/**
 * No.7 and lighter are now drawn the way No.1–6 are (the dye blend, `natural` in hair-shaders.ts):
 * it only changes the colour of the wearer's own strands, so the hair keeps its real shape and
 * texture. The separate light-shade painter redrew the hair from a tone table and read as a wig
 * sitting on the head. Open the page with ?lightShade to compare with that earlier way.
 */
const LIGHT_PAINTER = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("lightShade");

/** Whether a dye shade with this swatch colour is drawn as a light shade (see `light`) */
const isLight = (swatch: OkLch) => LIGHT_PAINTER && swatch.L >= LIGHT_SWATCH_L;

/**
 * The brand's HEX reference code of a shade the site knows (data/shades.ts). The try-on
 * reads it from there, not from the catalogue, so a swatch colour set in Shopify can't change
 * how a shade is drawn.
 */
const officialHex = (id: string) => OFFICIAL_SHADES.find((s) => s.id === id)?.hex;

/** Share of the hair that is darker than each tone */
export const STOP_QUANTILES = [0.03, 0.15, 0.3, 0.5, 0.7, 0.85, 0.97] as const;

/** Index of the middle tone (the median) in STOP_QUANTILES */
export const MID_STOP = 3;

export const luma = (c: ArrayLike<number>) => c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114;

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

function hexToRgb(hex: string): Rgb | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? m[1].replace(/./g, "$&$&") : m[1];
  const n = parseInt(h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/**
 * How each shade spreads from shadow to highlight when worn: for each of the seven tones,
 * its OKLab lightness and chroma as multiples of the shade's HEX reference colour's. No
 * colour is stored here, only the shape. Measured by running the try-on's own hair
 * segmentation over the on-model photo of each shade and averaging the hair pixels around
 * each of STOP_QUANTILES. The tones' hue is the reference colour's throughout.
 */
const WORN_SHAPE: Record<string, { L: number[]; C: number[] }> = {
  "shade-1": { L: [0.386, 0.5, 0.578, 0.697, 0.856, 1.061, 1.411], C: [1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 1.5] },
  "shade-3": { L: [0.489, 0.656, 0.77, 0.907, 1.082, 1.314, 1.725], C: [1.97, 1.61, 1.54, 1.48, 1.52, 1.57, 1.66] },
  "shade-4": { L: [0.352, 0.479, 0.571, 0.668, 0.796, 0.941, 1.224], C: [0.52, 0.67, 0.86, 0.93, 0.99, 1.03, 1.05] },
  "shade-5": { L: [0.324, 0.47, 0.572, 0.682, 0.802, 0.937, 1.195], C: [0.56, 0.89, 1.12, 1.27, 1.36, 1.38, 1.35] },
  "shade-6": { L: [0.334, 0.492, 0.594, 0.7, 0.819, 0.944, 1.167], C: [0.52, 0.78, 0.9, 1.0, 1.06, 1.07, 1.06] },
  "shade-7": { L: [0.282, 0.444, 0.547, 0.643, 0.739, 0.838, 1.007], C: [0.4, 0.69, 0.79, 0.85, 0.87, 0.88, 0.87] },
  "shade-8": { L: [0.345, 0.504, 0.593, 0.674, 0.763, 0.846, 0.988], C: [0.47, 0.74, 0.82, 0.84, 0.86, 0.82, 0.79] },
  "shade-9": { L: [0.428, 0.6, 0.67, 0.742, 0.811, 0.879, 0.988], C: [0.8, 0.95, 0.95, 0.92, 0.86, 0.77, 0.62] },
};

/**
 * Extra strand detail for the lightest shades (see HairShadeProfile.detail). No.9 lifts dark hair
 * furthest and its worn tones span the narrowest range (0.43–0.99 of the reference lightness, where
 * No.6 spans 0.33–1.17): the strands' light and shade came out too faint to show the hairstyle
 */
const LIGHT_DETAIL: Record<string, number> = {
  "shade-9": 2.0,
};

/** A measured shade's seven worn tones, coloured from its HEX reference code; null if not measured. */
function wornTones(id: string): Rgb[] | null {
  const shape = WORN_SHAPE[id];
  const hex = officialHex(id);
  const reference = hex ? hexToRgb(hex) : null;
  if (!shape || !reference) return null;
  const { L, C, h } = oklchOf(reference);
  return shape.L.map((l, i) => rgbOfOklch({ L: L * l, C: C * shape.C[i], h }));
}

/**
 * Brightness of the brightest surfaces in the photos WORN_SHAPE was measured
 * from. The engine compares the wearer's scene against this to light the shade
 * the way their own scene is lit.
 */
export const WORN_TONES_SCENE_WHITE = 0.72;

/**
 * How bright the darker hair (30th percentile) of each depth level is in those photos,
 * from level 2 (No.1 Black) to level 9 (No.9 Very Light Blonde).
 */
const LEVEL_TONES: [level: number, tone: number][] = [
  [2, 0.046],
  [3, 0.063],
  [4, 0.091],
  [5, 0.122],
  [6, 0.157],
  [7, 0.247],
  [8, 0.321],
  [9, 0.454],
];

/**
 * The depth level (1 = black … 10 = lightest blonde) that hair of the given
 * brightness looks like. `tone` is the brightness of the wearer's darker,
 * pigmented hair, already divided by how brightly their scene is lit. It is an
 * estimate from a camera picture: good to about a level either way.
 */
export function levelFromHairTone(tone: number): number {
  const first = LEVEL_TONES[0];
  const last = LEVEL_TONES[LEVEL_TONES.length - 1];
  if (tone <= first[1]) return Math.max(1, first[0] - (1 - tone / first[1]));
  if (tone >= last[1]) return Math.min(10, last[0] + (tone / last[1] - 1) * 2);
  let i = 0;
  while (tone > LEVEL_TONES[i + 1][1]) i++;
  const [levelA, toneA] = LEVEL_TONES[i];
  const [levelB, toneB] = LEVEL_TONES[i + 1];
  return levelA + ((tone - toneA) / (toneB - toneA)) * (levelB - levelA);
}

const GLOSS_PROFILE: HairShadeProfile = { kind: "gloss", stops: [] };

/*
 * A shade with no on-model photo (one added later in Shopify) gets its worn
 * tones worked out instead, from what the measured shades have in common:
 *  - darker shades spread wider from shadow to highlight than lighter ones;
 *  - a swatch photo is lit flat, so the shade worn is about two thirds as
 *    bright as its swatch, and a little more saturated;
 *  - failing a swatch photo, the shade worn is about half as bright as its
 *    hex, with shadows far more saturated than highlights.
 * Tones read from the swatch photo land close to measured ones (checked on the
 * eight measured shades: hue within a few degrees). The hex is a last resort:
 * the swatch colours set in Shopify are often not hair colours at all.
 */
const DARK_SPREAD = [0.21, 0.52, 0.73, 1, 1.34, 1.77, 2.62]; // No.4, relative to its median
const LIGHT_SPREAD = [0.45, 0.74, 0.87, 1, 1.13, 1.27, 1.48]; // No.9
const DARK_MEDIAN = 0.124; // worn median of No.4
const LIGHT_MEDIAN = 0.524; // worn median of No.9

const HEX_SATURATION = [2, 1.8, 1.65, 1.5, 1.3, 1.1, 0.9];
const SWATCH_SATURATION = 1.2;
const SWATCH_TO_WORN = 0.64;

/**
 * Seven worn tones around `median`, each taking its hue from `colourAt(i)` and
 * having that colour's saturation multiplied by `saturationAt(i)`.
 */
function spreadTones(median: number, colourAt: (i: number) => Rgb, saturationAt: (i: number) => number): Rgb[] {
  const lightness = clamp01((median - DARK_MEDIAN) / (LIGHT_MEDIAN - DARK_MEDIAN));
  return STOP_QUANTILES.map((_, i) => {
    const colour = colourAt(i);
    const y = Math.min(0.97, median * (DARK_SPREAD[i] + (LIGHT_SPREAD[i] - DARK_SPREAD[i]) * lightness));
    const k = y / Math.max(luma(colour), 1e-4);
    // Saturate around the tone's own brightness, stopping before any channel would go negative
    const lowest = Math.min(colour[0], colour[1], colour[2]) * k;
    const saturation = Math.min(saturationAt(i), lowest < y ? y / (y - lowest) : saturationAt(i));
    return colour.map((c) => clamp01(y + (c * k - y) * saturation)) as Rgb;
  });
}

function tonesFromHex(hex: string): Rgb[] {
  const base = hexToRgb(hex) ?? [0.31, 0.25, 0.21];
  const baseLuma = Math.max(luma(base), 0.02);
  // 0 = a hex as dark as No.4 Medium Brown's, 1 = as light as No.9 Very Light Blonde's
  const lightness = clamp01((baseLuma - 0.27) / (0.8 - 0.27));
  return spreadTones(
    baseLuma * (0.47 + 0.18 * lightness),
    () => base,
    (i) => HEX_SATURATION[i]
  );
}

/** Reads a swatch photo's own tones, shadow → highlight; null if it can't be read. */
async function readSwatchTones(url: string): Promise<Rgb[] | null> {
  try {
    const image = new Image();
    // Needed to read pixels of an image from another origin (Shopify's CDN allows it)
    image.crossOrigin = "anonymous";
    image.src = url;
    await image.decode();

    const size = 96;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(image, 0, 0, size, size);

    // The middle of the picture only: round swatches have a rim and empty corners
    const inset = Math.round(size * 0.2);
    const span = size - inset * 2;
    const { data } = ctx.getImageData(inset, inset, span, span);
    const pixels: Rgb[] = [];
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 250) pixels.push([data[i] / 255, data[i + 1] / 255, data[i + 2] / 255]);
    }
    if (pixels.length < span * span * 0.5) return null;
    pixels.sort((a, b) => luma(a) - luma(b));

    return STOP_QUANTILES.map((q) => {
      const from = Math.floor(pixels.length * Math.max(0, q - 0.03));
      const to = Math.max(from + 1, Math.ceil(pixels.length * Math.min(1, q + 0.03)));
      const sum: Rgb = [0, 0, 0];
      for (let i = from; i < to; i++) for (let c = 0; c < 3; c++) sum[c] += pixels[i][c];
      return sum.map((v) => v / (to - from)) as Rgb;
    });
  } catch {
    // Couldn't load, or the server doesn't allow its pixels to be read
    return null;
  }
}

type ProfiledShade = Pick<ShadeProduct, "id" | "name" | "hex" | "colorFamily" | "swatchImage" | "swatchThumb">;

const profileCache = new Map<string, HairShadeProfile>();
const cacheKey = (shade: ProfiledShade) => `${shade.id}|${shade.hex}`;

/**
 * The try-on profile for a shade, available at once: its measured worn tones,
 * or else tones worked out from its hex (see loadSwatchProfile for a better
 * estimate that takes a moment).
 */
export function getHairShadeProfile(shade: ProfiledShade): HairShadeProfile {
  if (shade.id === "shade-0-0" || shade.colorFamily === "clear" || /\bclear\b/i.test(shade.name)) {
    return GLOSS_PROFILE;
  }

  const cached = profileCache.get(cacheKey(shade));
  if (cached) return cached;

  const measured = wornTones(shade.id);
  const stops = measured ?? tonesFromHex(shade.hex);

  // Clear's silver replaces the hair's tones; every dye shade keeps the wearer's own
  const natural = shade.id !== "shade-0-0";
  const swatch = oklchOf(hexToRgb(officialHex(shade.id) ?? shade.hex) ?? stops[MID_STOP]);
  const profile: HairShadeProfile = natural
    ? { kind: "colour", stops, natural, swatch, lighten: lightenFor(swatch), light: isLight(swatch), detail: LIGHT_DETAIL[shade.id] }
    : { kind: "colour", stops };
  const liftHex = OLD_LIFT && LIFT_SHADES.includes(shade.id) ? officialHex(shade.id) : undefined;
  if (liftHex && profile.natural) {
    profile.light = false;
    profile.lift = true;
    profile.liftRgb = hexToRgb(liftHex)!;
  }
  profileCache.set(cacheKey(shade), profile);
  return profile;
}

const swatchProfiles = new Map<string, Promise<HairShadeProfile | null>>();

/**
 * For a shade without measured tones: a profile read from its swatch photo,
 * which is truer than the one worked out from its hex. Resolves null when the
 * shade doesn't need one (it is measured, or Clear) or the photo can't be read.
 * Once resolved, getHairShadeProfile returns the same profile.
 */
export function loadSwatchProfile(shade: ProfiledShade): Promise<HairShadeProfile | null> {
  if (WORN_SHAPE[shade.id] || getHairShadeProfile(shade).kind === "gloss") return Promise.resolve(null);

  const key = cacheKey(shade);
  let pending = swatchProfiles.get(key);
  if (!pending) {
    pending = readSwatchTones(swatchThumbnail(shade)).then((tones) => {
      if (!tones) return null;
      const swatch = oklchOf(tones[MID_STOP]);
      const stops = spreadTones(
        luma(tones[MID_STOP]) * SWATCH_TO_WORN,
        (i) => tones[i],
        () => SWATCH_SATURATION
      );
      const profile: HairShadeProfile = {
        kind: "colour",
        natural: true,
        swatch,
        lighten: lightenFor(swatch),
        light: isLight(swatch),
        stops,
      };
      profileCache.set(key, profile);
      return profile;
    });
    swatchProfiles.set(key, pending);
  }
  return pending;
}
