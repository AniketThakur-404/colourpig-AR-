/**
 * OKLab, the colour space the dye blend works in (see `natural` in hair-shaders.ts).
 * L runs 0–1; a and b are the green–red and blue–yellow axes. Chroma is the length of
 * (a, b) and hue its angle (about 60° is golden brown, lower is redder).
 */

import type { Rgb } from "./shade-profiles";

export const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

export type OkLab = [L: number, a: number, b: number];

export function rgbToOklab(rgb: ArrayLike<number>): OkLab {
  return linearToOklab([toLinear(rgb[0]), toLinear(rgb[1]), toLinear(rgb[2])]);
}

/** OKLab of a colour given in linear light (0–1, not gamma-encoded). */
export function linearToOklab(rgb: ArrayLike<number>): OkLab {
  const r = rgb[0];
  const g = rgb[1];
  const b = rgb[2];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** A shade's colour in OKLab polar form: mean lightness, mean chroma, hue in radians. */
export interface OkLch {
  L: number;
  C: number;
  h: number;
}

export function oklchOf(colour: Rgb): OkLch {
  const [L, a, b] = rgbToOklab(colour);
  return { L, C: Math.hypot(a, b), h: Math.atan2(b, a) };
}

/** OKLab lightness of an sRGB colour given as 0–255 bytes, via a lookup of the linear values. */
const LINEAR = Float32Array.from({ length: 256 }, (_, v) => toLinear(v / 255));
export function oklabLightness(r: number, g: number, b: number): number {
  const lr = LINEAR[r];
  const lg = LINEAR[g];
  const lb = LINEAR[b];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
}

const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

/** sRGB (0–1, clamped) of an OKLab colour given in polar form. */
export function rgbOfOklch({ L, C, h }: OkLch): Rgb {
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  return linear.map((c) => Math.min(1, Math.max(0, toGamma(Math.max(c, 0))))) as Rgb;
}
