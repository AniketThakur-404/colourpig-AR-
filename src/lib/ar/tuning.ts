/**
 * Settings for the dye blend (see `natural` in hair-shaders.ts). The defaults are the
 * shipped look. The try-on shows sliders for these when its page is opened with ?tune,
 * and the test grid at /try-on-test renders every shade with them.
 */

export interface TryOnTuning {
  /** How far the hair's mean lightness moves toward the swatch's (0 = not at all, 1 = all the way) */
  lift: number;
  /** How much of the recoloured hair replaces the original */
  strength: number;
  /** The same as `lift`, for No.7 (lighter shades go a little further): they have much further to go than No.1–6 */
  blondeLift: number;
  /** Least chroma, as a share of the swatch's, that the darkest strands get */
  chromaFloor: number;
  /** Hair probability counted as half hair */
  maskThreshold: number;
  /** Guided filter radius (how far the mask is fitted to the picture's edges), in camera pixels */
  guidedRadius: number;
  /** Width of the soft outer edge of the hair, in camera pixels */
  feather: number;
  /**
   * Light shades (No.7 and lighter): how far the hair's shadows, mids and highlights move
   * from where the wearer's own sit toward where the shade puts them when worn (0–1)
   */
  lightLift: number;
  /** Light shades: how much of the recoloured hair replaces the original */
  lightStrength: number;
  /** Light shades: strand detail given back on top of the lightened hair (1 = as it was) */
  lightDetail: number;
  /** Light shades: how far the colour pulls back from the hair's edge next to skin (0–1) */
  lightPullBack: number;
}

export const DEFAULT_TUNING: TryOnTuning = {
  lift: 0.2,
  strength: 0.75,
  blondeLift: 0.5,
  chromaFloor: 0.35,
  maskThreshold: 0.3,
  guidedRadius: 10,
  feather: 11,
  lightLift: 0.85,
  lightStrength: 0.88,
  lightDetail: 1.6,
  lightPullBack: 0.85,
};

export const TUNING_SLIDERS: { key: keyof TryOnTuning; label: string; min: number; max: number; step: number }[] = [
  { key: "lift", label: "Lift (mean toward swatch)", min: 0, max: 0.6, step: 0.01 },
  { key: "strength", label: "Strength", min: 0, max: 1, step: 0.01 },
  { key: "blondeLift", label: "No.7-9: lift (how light)", min: 0.2, max: 0.75, step: 0.01 },
  { key: "chromaFloor", label: "Chroma floor", min: 0, max: 1, step: 0.01 },
  { key: "maskThreshold", label: "Mask threshold", min: 0.15, max: 0.6, step: 0.01 },
  { key: "guidedRadius", label: "Guided filter radius (px)", min: 4, max: 24, step: 1 },
  { key: "feather", label: "Matte feather (px)", min: 0, max: 16, step: 0.5 },
  { key: "lightLift", label: "Light shades: lift toward worn", min: 0, max: 1, step: 0.01 },
  { key: "lightStrength", label: "Light shades: strength", min: 0.5, max: 1, step: 0.01 },
  { key: "lightDetail", label: "Light shades: strand detail", min: 0.8, max: 1.6, step: 0.01 },
  { key: "lightPullBack", label: "Light shades: edge pull-back at skin", min: 0, max: 1, step: 0.01 },
];
