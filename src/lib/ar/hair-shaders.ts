/**
 * GLSL for the hair try-on (WebGL2).
 *
 * The segmentation model only says roughly where the hair is: a soft 256px
 * mask. These passes turn that into a mask that follows individual strands,
 * holds still from frame to frame, and stays off anything in front of the hair.
 *
 * Precise pipeline (needs half-float render targets; nearly every device has them):
 *  1. MOMENTS + COEFFICIENTS work out, for each small region, how the picture's
 *     colours relate to the mask there ("in this region dark means hair, pale
 *     means background"). Applying that rule to the full-resolution picture
 *     gives a mask at the picture's own sharpness, strand by strand. This is a
 *     guided filter.
 *  2. FIELDS records the colour of the hair and of its surroundings region by region.
 *  3. STEADY decides how much of each pixel to colour, then blends the answer
 *     (and the pixel's brightness) with the previous frame's wherever the
 *     picture has not moved.
 *  4. COMPOSITE recolours through the tone lookup table.
 *
 * Fallback pipeline: MATTE (a simpler edge-following blur of the mask), FIELDS,
 * then COMPOSITE doing the coverage decision itself, with no steadying.
 *
 * All image coordinates run top-to-bottom (v = 0 is the top row).
 */

export const VERTEX = /* glsl */ `#version 300 es
in vec2 aPosition;
uniform float uFlipY;
out vec2 vUv;
void main() {
  vUv = vec2(aPosition.x * 0.5 + 0.5, uFlipY > 0.5 ? 0.5 - aPosition.y * 0.5 : 0.5 + aPosition.y * 0.5);
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

/** The model's mask, read in picture coordinates (it covers only the head crop). */
const MASK_AT = /* glsl */ `
uniform sampler2D uMask;
uniform vec4 uRoi; // xy: crop origin in frame uv, zw: 1 / crop size in frame uv

float maskAt(vec2 uv) {
  vec2 m = (uv - uRoi.xy) * uRoi.zw;
  vec2 inside = step(vec2(0.0), m) * step(m, vec2(1.0));
  return texture(uMask, m).r * inside.x * inside.y;
}`;

/*
 * Fallback: each output pixel looks at the mask around it, but trusts a
 * neighbour only if that neighbour is a similar colour in the picture. Mask
 * values stop spreading at a real colour edge, which pulls the soft edge onto
 * the hairline.
 */
export const MATTE_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;

uniform sampler2D uFrame;
uniform vec2 uMaskTexel; // one mask pixel, in frame uv
uniform float uGuideLod; // how much to smooth the picture before comparing colours
uniform float uColourFalloff;
${MASK_AT}

in vec2 vUv;
out vec4 outColour;

const vec2 RING[12] = vec2[12](
  vec2(1.0, 0.0), vec2(0.5, 0.866), vec2(-0.5, 0.866),
  vec2(-1.0, 0.0), vec2(-0.5, -0.866), vec2(0.5, -0.866),
  vec2(1.732, 1.0), vec2(0.0, 2.0), vec2(-1.732, 1.0),
  vec2(-1.732, -1.0), vec2(0.0, -2.0), vec2(1.732, -1.0)
);

void main() {
  vec3 here = textureLod(uFrame, vUv, uGuideLod).rgb;
  float sum = maskAt(vUv);
  float weight = 1.0;

  for (int i = 0; i < 12; i++) {
    vec2 uv = vUv + RING[i] * uMaskTexel;
    vec3 diff = textureLod(uFrame, uv, uGuideLod).rgb - here;
    float w = (i < 6 ? 0.8 : 0.45) * exp(-dot(diff, diff) * uColourFalloff);
    sum += w * maskAt(uv);
    weight += w;
  }

  outColour = vec4(sum / weight, 0.0, 0.0, 1.0);
}`;

/*
 * Guided filter, step 1: per small pixel, the picture's colour I (centred on
 * mid-grey for precision), the mask p, and their products. Blurring these
 * (through mipmaps) gives the averages the next step needs.
 */
export const MOMENTS_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;

uniform sampler2D uFrame;
${MASK_AT}

in vec2 vUv;
layout(location = 0) out vec4 outA; // I, p
layout(location = 1) out vec4 outB; // I * p, Ir * Ir
layout(location = 2) out vec4 outC; // Ir * Ig, Ir * Ib, Ig * Ig, Ig * Ib
layout(location = 3) out vec4 outD; // Ib * Ib

void main() {
  vec3 i = texture(uFrame, vUv).rgb - 0.5;
  float p = maskAt(vUv);
  outA = vec4(i, p);
  outB = vec4(i * p, i.r * i.r);
  outC = vec4(i.r * i.g, i.r * i.b, i.g * i.g, i.g * i.b);
  outD = vec4(i.b * i.b, 0.0, 0.0, 1.0);
}`;

/*
 * Guided filter, step 2: within each window, the straight-line rule
 * mask = a . colour + b that best fits the model's mask. Where hair and
 * background differ in colour the rule is steep and the mask will follow
 * every strand; where they don't (uEpsilon decides how much difference
 * counts) it flattens out to the plain blurred mask.
 */
export const COEFFICIENTS_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;

uniform sampler2D uMomentA;
uniform sampler2D uMomentB;
uniform sampler2D uMomentC;
uniform sampler2D uMomentD;
uniform float uWindowLod;
uniform float uEpsilon;

in vec2 vUv;
out vec4 outFit;

void main() {
  vec4 a = textureLod(uMomentA, vUv, uWindowLod);
  vec4 b = textureLod(uMomentB, vUv, uWindowLod);
  vec4 c = textureLod(uMomentC, vUv, uWindowLod);
  float bb = textureLod(uMomentD, vUv, uWindowLod).r;

  vec3 mean = a.rgb;
  float meanMask = a.a;
  vec3 together = b.rgb - mean * meanMask; // how colour and mask vary together
  mat3 spread = mat3(
    b.a - mean.r * mean.r + uEpsilon, c.r - mean.r * mean.g, c.g - mean.r * mean.b,
    c.r - mean.r * mean.g, c.b - mean.g * mean.g + uEpsilon, c.a - mean.g * mean.b,
    c.g - mean.r * mean.b, c.a - mean.g * mean.b, bb - mean.b * mean.b + uEpsilon
  );
  vec3 slope = inverse(spread) * together;
  outFit = vec4(slope, meanMask - dot(slope, mean));
}`;

/*
 * Writes two small pictures: one holding only what is certainly hair, one only
 * what is certainly not. Blurring each (through its mipmaps) and dividing the
 * colour by the coverage gives, for any spot, the average colour of the hair
 * near it and of the background near it.
 */
export const FIELDS_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;

uniform sampler2D uFrame;
uniform sampler2D uMatte;
uniform vec4 uPick; // which channel of uMatte holds the mask

in vec2 vUv;
layout(location = 0) out vec4 outHair;
layout(location = 1) out vec4 outBack;

void main() {
  vec3 colour = texture(uFrame, vUv).rgb;
  float matte = dot(texture(uMatte, vUv), uPick);
  float hair = smoothstep(0.8, 0.95, matte);
  float back = 1.0 - smoothstep(0.03, 0.12, matte);
  outHair = vec4(colour * hair, hair);
  outBack = vec4(colour * back, back);
}`;

/**
 * How to treat a pixel, given the mask there and the pixel itself. Shared by both pipelines.
 * Returns x: how much of the pixel to recolour outright, y: for the rest of it, what share
 * is hair mixed into something else (see the end of the function).
 */
const HAIR_COVER = /* glsl */ `
uniform vec2 uHairRange; // the wearer's darkest and brightest hair tones, as photographed
uniform sampler2D uHairField;
uniform sampler2D uBackField;
uniform vec4 uSkin; // rgb: the wearer's skin tone. a: how far it can be trusted to tell skin from their hair
uniform vec2 uSkinVeto; // brightness relative to skin from which a skin-coloured pixel starts and ends counting as skin
uniform float uThreshold; // mask confidence counted as half hair (0.4 before tuning existed)

const vec3 LUMA = vec3(0.299, 0.587, 0.114);

// Colour (times coverage) and coverage around a spot. The nearest surroundings count
// most; wider ones fill in where there is nothing certain close by.
vec4 nearby(sampler2D field, vec2 uv) {
  return textureLod(field, uv, 1.5) + 0.25 * textureLod(field, uv, 3.0) + 0.0625 * textureLod(field, uv, 4.5);
}

vec2 hairCover(float matte, float nearHair, vec3 source, vec2 uv) {
  float y = dot(source, LUMA);

  // Coverage comes first: hair is covered generously right to its edge, so no rim of
  // the old colour (or of grey) is left. The one exception is a pixel the mask is
  // unsure about that is also brighter than any of the wearer's hair, or far darker:
  // that is background showing between loose strands, and it is covered only as far
  // as the mask is confident, so the colour doesn't hang in the air around frizzy hair.
  float tooBright = smoothstep(uHairRange.y + 0.06, uHairRange.y + 0.24, y);
  float tooDark = (1.0 - smoothstep(uHairRange.x * 0.3, uHairRange.x * 0.7, y)) * smoothstep(0.1, 0.2, uHairRange.x);
  // The model's soft hair probability is the alpha; uThreshold is where it counts as half hair
  float cover = mix(smoothstep(uThreshold - 0.17, uThreshold + 0.25, matte), smoothstep(0.45, 0.9, matte), max(tooBright, tooDark));
  if (nearHair < 0.03) return vec2(cover, 0.0);

  vec4 hairField = nearby(uHairField, uv);
  vec4 backField = nearby(uBackField, uv);
  if (hairField.a < 0.003) return vec2(cover, 0.0);
  vec3 hairHere = hairField.rgb / hairField.a;
  float mixedIn = 0.0;

  // Loose strands and the hairline. Around frizzy or wispy hair the mask is a soft cloud
  // that takes in the background between the strands, and colouring all of it leaves a
  // haze hanging around the hair. So where the mask is unsure, and the hair nearby is a
  // clearly different colour from what is behind it, a pixel that matches the background
  // colour is left alone. Anything that differs from the background is still covered in
  // full, whatever its colour: a grey strand is no more like the wall than a dark one.
  if (matte < 0.92 && backField.a > 0.003) {
    vec3 backHere = backField.rgb / backField.a;
    vec3 apart = hairHere - backHere;
    vec3 off = source - backHere;
    float distance2 = max(dot(apart, apart), 0.0001);
    // 0: exactly the background colour. 1: as far from it as the hair is
    float unlikeBack = sqrt(dot(off, off) / distance2);
    // Only where hair and background are far apart in colour (silver hair against a pale
    // wall is not), and only for pixels that sit right at the background colour
    float distinct = smoothstep(0.05, 0.14, distance2);
    float sure = distinct * (1.0 - smoothstep(0.6, 0.9, matte));
    cover *= 1.0 - sure * (1.0 - smoothstep(0.15, 0.45, unlikeBack));

    // Pixels that are part hair, part something else: the fine hairs of the hairline over
    // skin, a strand across the background. Recolouring only "the hair part" by blending
    // with the old picture would leave the old hair colour in the mix, which shows as a
    // dark outline when the new shade is lighter (a pale one when it is darker). A pixel
    // whose colour lies on the straight line from the local background colour to the local
    // hair colour is such a mix, and its place on that line is its share of hair. The
    // composite swaps that share from the old hair colour to the new.
    float along = clamp(dot(off, apart) / distance2, 0.0, 1.0);
    vec3 stray = off - along * apart;
    float onLine = 1.0 - smoothstep(0.02, 0.1, dot(stray, stray) / distance2);
    mixedIn = along * onLine * distinct * smoothstep(0.03, 0.15, nearHair);
  }

  // A hand in front of the hair. The model usually leaves it out of the mask, but not
  // always, and colour painted on fingers is the one mistake nobody misses. A pixel
  // with the wearer's own skin colouring and roughly their skin's brightness, and
  // unlike the hair around it, is skin. (Much dimmer doesn't count: along the hairline
  // a pixel that is half skin, half dark hair has skin's colouring too, and must still
  // be coloured.) The engine switches this off (uSkin.a = 0) for people whose hair is
  // itself close to their skin colour.
  if (uSkin.a > 0.0) {
    float skinY = max(dot(uSkin.rgb, LUMA), 0.02);
    vec3 tint = source / max(y, 0.02) - uSkin.rgb / skinY;
    float brightness = y / skinY;
    float skinLike = (1.0 - smoothstep(0.012, 0.05, dot(tint, tint)))
      * smoothstep(uSkinVeto.x, uSkinVeto.y, brightness) * (1.0 - smoothstep(1.7, 2.1, brightness));
    vec3 fromHair = source - hairHere;
    float skinKeep = 1.0 - uSkin.a * skinLike * smoothstep(0.015, 0.05, dot(fromHair, fromHair));
    cover *= skinKeep;
    mixedIn *= skinKeep;
  }

  return vec2(cover, mixedIn);
}`;

/*
 * Precise pipeline: the strand-level mask, the coverage decision, and the
 * steadying against the previous frame. Output: r = coverage, g = brightness,
 * b = share of hair mixed into the rest of the pixel.
 */
export const STEADY_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;

uniform sampler2D uFrame;
uniform sampler2D uPrevFrame;
uniform sampler2D uFit;        // the guided filter's rule per region: rgb = slope, a = offset
uniform sampler2D uMomentA;    // a: the model's mask in picture coordinates (its mipmaps average it)
uniform sampler2D uPrevSteady;
uniform float uFitLod;
uniform float uHold;           // share of the previous answer kept where nothing moved (0: no history yet)
${HAIR_COVER}

in vec2 vUv;
out vec4 outSteady;

void main() {
  vec3 source = texture(uFrame, vUv).rgb;

  // The region's rule, applied to this exact pixel: the mask at full sharpness
  vec4 fit = textureLod(uFit, vUv, uFitLod);
  float matte = clamp(dot(fit.rgb, source - 0.5) + fit.a, 0.0, 1.0);
  // The rule is only a guide for where the model is unsure. Where the model sees no hair
  // anywhere near, there is none here, however hair-coloured the pixel. Where it is sure,
  // the pixel is hair whatever its colour: a grey strand, or a glint of light on black hair
  matte = min(matte, smoothstep(0.02, 0.2, textureLod(uMomentA, vUv, 2.0).a));
  float sure = smoothstep(0.8, 0.95, textureLod(uMomentA, vUv, 0.0).a);
  matte = max(matte, sure);
  vec2 decided = hairCover(matte, textureLod(uMomentA, vUv, 1.0).a, source, vUv);
  float cover = decided.x;
  float y = dot(source, LUMA);

  // Has the picture changed here since the last frame? Compared slightly blurred, so
  // camera grain doesn't count as movement; and over a wider area too, so the colour's edge
  // counts as moving when what is beside it moves (else it would hold its old place)
  vec3 change = textureLod(uFrame, vUv, 1.5).rgb - textureLod(uPrevFrame, vUv, 1.5).rgb;
  vec3 changeWide = textureLod(uFrame, vUv, 3.5).rgb - textureLod(uPrevFrame, vUv, 3.5).rgb;
  float moved = smoothstep(0.025, 0.075, max(abs(dot(change, LUMA)), 2.0 * abs(dot(changeWide, LUMA))));
  float keep = uHold * (1.0 - moved);

  vec4 before = texture(uPrevSteady, vUv);
  // Colour builds up steadily but leaves at once, e.g. when a hand comes across
  float keepCover = cover < before.r - 0.2 ? 0.0 : keep;
  outSteady = vec4(mix(cover, before.r, keepCover), mix(y, before.g, keep), mix(decided.y, before.b, keep), 1.0);
}`;

export const COMPOSITE_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;

uniform sampler2D uFrame;
uniform sampler2D uSteady; // precise pipeline: coverage and steadied brightness
uniform sampler2D uMatte;  // fallback pipeline: the mask
uniform int uPrecise;
uniform sampler2D uLut;
uniform sampler2D uZone;
uniform vec4 uZoneRoi;   // maps frame uv into the zone grid (same form as uRoi)
uniform vec2 uScale;     // canvas uv -> frame uv (crops or letterboxes the picture)
uniform float uMirror;
uniform float uSplit;    // canvas x left of which the untouched picture shows (-1: off)
uniform float uStrength;
uniform float uDenoise;  // fallback pipeline only
uniform int uGloss;      // 1: Clear, which keeps the wearer's own colour
uniform float uEdgeCap;  // brightness of their well-lit hair
uniform vec3 uBackdrop;

// Dye shades (uNatural = 1): see natural() below
uniform int uNatural;
uniform float uHairMeanL;  // mean OKLab L of the wearer's hair (alpha-weighted, smoothed over frames)
uniform vec3 uTargetLCh;   // the swatch's mean OKLab lightness, chroma and hue (radians)
uniform float uLift;       // how far the hair's mean lightness moves toward the swatch's
uniform float uChromaFloor;// least share of the swatch's chroma, for the darkest strands
uniform float uLighten;    // light shades (No.7+): 1 = lighten in proportion (see natural())
uniform float uMix;        // how much of the recoloured hair replaces the original
// No.7, No.8, No.9 (uLiftShade = 1): drawn by liftToShade below instead of natural()
uniform int uLiftShade;
uniform vec3 uShadeRgb;    // the swatch colour, sRGB 0–1
uniform float uHairMeanLin;// mean linear luminance of the wearer's hair (measured in the engine)
uniform float uRelGain;    // mean of pow(rel, 0.8) over the wearer's hair (measured in the engine)
// Light shades, No.7 and lighter (uLightShade = 1): drawn by lightShade below
uniform int uLightShade;
uniform float uLightDetail;// strand detail given back on top of the lightened hair (1 = as it was)
uniform float uDetailBoost;// extra strand-sized detail for the lightest shades (0 = none), see the light branch of main
uniform float uEdgeCapL;   // OKLab lightness of the wearer's well-lit hair (70th percentile)
uniform float uLightDenoise;// 0–0.7: how much camera grain to smooth out of the strand detail (dark hair)
uniform float uPullBack;   // how far the soft edge pulls back where skin is next to it
uniform int uProbe;        // test harness only (/try-on-test): output coverage and brightness, not colour
uniform float uFeather;    // soft outer edge, in frame pixels
uniform vec2 uTexel;       // one frame pixel, in uv
uniform sampler2D uFace;   // the model's face-skin mask (light shades: where the skin rules apply)
uniform vec4 uFaceRoi;     // maps frame uv into it (same form as uRoi)
${HAIR_COVER}

in vec2 vUv;
out vec4 outColour;

// OKLab, as in oklab.ts
vec3 toLinear(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
vec3 toGamma(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c)); }
vec3 toOklab(vec3 rgb) {
  vec3 c = toLinear(clamp(rgb, 0.0, 1.0));
  vec3 lms = pow(vec3(
    dot(c, vec3(0.4122214708, 0.5363325363, 0.0514459929)),
    dot(c, vec3(0.2119034982, 0.6806995451, 0.1073969566)),
    dot(c, vec3(0.0883024619, 0.2817188376, 0.6299787005))
  ), vec3(1.0 / 3.0));
  return vec3(
    dot(lms, vec3(0.2104542553, 0.7936177850, -0.0040720468)),
    dot(lms, vec3(1.9779984951, -2.4285922050, 0.4505937099)),
    dot(lms, vec3(0.0259040371, 0.7827717662, -0.8086757660))
  );
}
vec3 fromOklab(vec3 lab) {
  vec3 lms = vec3(
    lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z,
    lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z,
    lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z
  );
  lms = lms * lms * lms;
  vec3 c = vec3(
    dot(lms, vec3(4.0767416621, -3.3077115913, 0.2309699292)),
    dot(lms, vec3(-1.2684380046, 2.6097574011, -0.3413193965)),
    dot(lms, vec3(-0.0041960863, -0.7034186147, 1.7076147010))
  );
  return clamp(toGamma(max(c, 0.0)), 0.0, 1.0);
}

float skinLikeAt(vec2 uv) {
  vec3 c = textureLod(uFrame, uv, 2.0).rgb;
  float y = max(dot(c, LUMA), 0.02);
  float skinY = max(dot(uSkin.rgb, LUMA), 0.02);
  vec3 tint = c / y - uSkin.rgb / skinY;
  float brightness = y / skinY;
  return (1.0 - smoothstep(0.012, 0.05, dot(tint, tint))) * smoothstep(0.62, 0.8, brightness) * (1.0 - smoothstep(1.7, 2.1, brightness));
}

float faceAt(vec2 uv) {
  vec2 m = (uv - uFaceRoi.xy) * uFaceRoi.zw;
  vec2 inside = step(vec2(0.0), m) * step(m, vec2(1.0));
  return texture(uFace, m).r * inside.x * inside.y;
}

float coverAt(vec2 uv) {
  return uPrecise == 1 ? texture(uSteady, uv).r : texture(uMatte, uv).r;
}

/*
 * Dye on real hair, by colour transfer in OKLab.
 *  - Lightness: the hair's mean moves uLift of the way toward the swatch's, and every pixel
 *    keeps its own distance from that mean, so contrast and strand texture are untouched
 *    (the contrast factor is 1 and never less).
 *  - Colour: one hue for the whole head, the swatch's, so the tint is even everywhere.
 *    Chroma follows lightness, capped at the swatch's own: dark strands get a weaker
 *    version of the same tint (never below uChromaFloor of it), highlights never more
 *    than the swatch has.
 *  - The result replaces uMix of the original.
 */
/*
 * Light shades (uLighten = 1, No.7 and lighter) are far lighter than the hair they go on.
 * Adding one large step of lightness to every strand lifts deep shadows almost as high as
 * highlights: the hair flattens into one even sheet (milky grey, or orange once tinted),
 * worst on dark hair in dim light. For them each strand is lightened in proportion to its
 * own lightness instead. The hair's mean lands in the same place, but shadows stay deep
 * and highlights lift more, so the strand texture survives, as it does on real
 * lightened hair. Darker shades take only small steps, where the two agree closely.
 */
vec3 natural(vec3 source) {
  float L0 = toOklab(source).x;
  float mean1 = mix(uHairMeanL, uTargetLCh.x, uLift);
  float L1 = mix(mean1 + (L0 - uHairMeanL), L0 * mean1 / max(uHairMeanL, 1e-3), uLighten);
  float C1 = uTargetLCh.y * clamp(L1 / max(uTargetLCh.x, 1e-3), uChromaFloor, 1.0);
  vec3 recoloured = fromOklab(vec3(L1, C1 * cos(uTargetLCh.z), C1 * sin(uTargetLCh.z)));
  return mix(source, recoloured, uMix);
}

/*
 * Light shades (No.7 and lighter), far lighter than most hair they go on. Real lightened hair
 * keeps its light and shade and its strands, and its colour changes from shadow to highlight;
 * one colour scaled by brightness looks painted. So:
 *  - The hair's lightness is split into a base (the picture slightly blurred: the light and
 *    shade of the head) and detail (each strand's difference from it).
 *  - The base goes through the light table (uLut, see buildLightLut in tone-curve.ts), which
 *    moves the wearer's shadows, mids and highlights onto the shade's worn tones, and gives
 *    the shade's colour at the lightness each lands on.
 *  - The detail goes back on top, a little stronger (uLightDetail), so strands stay crisp.
 *    On dark hair much of the detail is camera grain, which lightening would make plain, so
 *    it is read from a slightly smoothed picture (uLightDenoise, set from how dark the hair is).
 *  - Darker strands than their base get proportionally less colour, never more than the worn
 *    tones have.
 *  - The result replaces uMix of the original.
 * "sure" is how surely the pixel is all hair: edge pixels, part background, are held to the
 * brightness of well-lit hair, so a bright wall behind them doesn't read as shine.
 */
vec3 lightShade(vec3 source, vec3 fine, vec3 blurred, float sure) {
  float L0 = toOklab(fine).x;
  float base = toOklab(blurred).x;
  L0 = mix(min(L0, uEdgeCapL), L0, sure);
  base = mix(min(base, uEdgeCapL), base, sure);
  vec4 shade = texture(uLut, vec2(base * (255.0 / 256.0) + 0.5 / 256.0, 0.5));
  // Keep strand ridges and shadow grooves crisp without muting dark-hair texture
  float gain = uLightDetail * mix(1.0 - 0.15 * uLightDenoise, 1.0, smoothstep(0.1, 0.25, base));
  float L1 = clamp(shade.r + (L0 - base) * gain, 0.0, 0.98);
  vec2 ab = (shade.gb - 0.5) / 5.0 * clamp(L1 / max(shade.r, 1e-3), 0.0, 1.0); // 5: LIGHT_AB_SCALE
  return mix(source, fromOklab(vec3(L1, ab)), uMix);
}

vec3  toLin(vec3 c)  { return pow(c, vec3(2.2)); }
vec3  toSrgb(vec3 c) { return pow(c, vec3(1.0/2.2)); }
float luma(vec3 c)   { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

vec3 liftToShade(vec3 srcSrgb, vec3 shadeSrgb, float hairMeanL) {
  vec3 src = toLin(srcSrgb);
  vec3 tgt = toLin(shadeSrgb);
  float L  = luma(src);
  float tL = luma(tgt);
  // (Floor 0.03, not 0.15: on dark hair most strands are below 15% of the mean, and a higher
  // floor gives them all one flat colour. Power 0.8, not 0.55: 0.55 squeezed the hair's light and
  // shade to about half, which read as a flat painted cap. Divided by uRelGain so the hair's average lands on the
  // swatch's luminance instead of below it)
  float rel  = clamp(L / max(hairMeanL, 0.01), 0.03, 3.5);
  float newL = min(tL * pow(rel, 0.8) / max(uRelGain, 0.2), 0.95);
  vec3 col = tgt * (newL / max(tL, 1e-4));
  float shine = smoothstep(1.6, 3.0, rel);
  col = mix(col, mix(tgt, vec3(tL), 0.35) * 1.25, shine * 0.35);
  return toSrgb(clamp(col, 0.0, 1.0));
}

void main() {
  vec2 canvasUv = vUv;
  if (uMirror > 0.5) canvasUv.x = 1.0 - canvasUv.x;
  vec2 uv = (canvasUv - 0.5) * uScale + 0.5;

  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    outColour = vec4(uBackdrop, 1.0);
    return;
  }

  vec3 source = texture(uFrame, uv).rgb;
  float y = dot(source, LUMA);

  float cover;   // how much of this pixel to recolour outright
  float mixedIn; // for the rest of it: the share that is hair mixed into something else
  float yTone;   // the brightness the new colour is laid over
  // Light shades: the pixel with its camera grain taken out where the picture is still. STEADY
  // holds each pixel's brightness over frames wherever nothing moved (steady.g); the light
  // table is steep, and fed the raw pixel it turned grain into a shimmer over the whole hair
  vec3 held = source;
  float detail;  // strand detail to give back afterwards (fallback only)
  if (uPrecise == 1) {
    vec4 steady = texture(uSteady, uv);
    cover = steady.r;
    yTone = steady.g;
    // Only grain-sized differences are held back: anything larger is the hair itself moving or
    // its texture, shown at once. Holding it all smeared the strands on a slowly moving head and
    // made pixels flip between held and fresh where movement started (fast-moving specks)
    held = clamp(source + clamp(steady.g - y, -0.025, 0.025), 0.0, 1.0);
    mixedIn = steady.b;
    detail = 0.0;
  } else {
    vec2 decided = hairCover(texture(uMatte, uv).r, texture(uMatte, uv, 2.0).r, source, uv);
    cover = decided.x;
    mixedIn = decided.y;
    // A slightly blurred copy of the picture: its brightness carries less camera noise
    yTone = mix(y, dot(texture(uFrame, uv, 1.25).rgb, LUMA), uDenoise);
    detail = (y - yTone) / max(yTone, 0.04) * 0.6;
  }
  if (uGloss == 1) mixedIn = 0.0; // Clear changes no colour, so there is nothing to swap

  if (uNatural == 1 && uFeather > 0.0 && max(cover, mixedIn) > 0.004) {
    // Soft two-ring outer edge (uFeather ~11 px): colour fades smoothly from 100% in the
    // centre to 0% at the border, and pulls back extra gradually near forehead/temple/ear skin.
    float around = 0.0;
    float skinSum = 0.0;
    float skinMax = 0.0;
    for (int i = 0; i < 8; i++) {
      float angle = float(i) * 0.785398;
      vec2 dir = vec2(cos(angle), sin(angle));
      vec2 innerAt = uv + dir * (uFeather * 0.5) * uTexel;
      vec2 outerAt = uv + dir * uFeather * uTexel;
      around += coverAt(innerAt) + coverAt(outerAt);
      if (uSkin.a > 0.0) {
        float sInner = skinLikeAt(innerAt);
        float sOuter = skinLikeAt(outerAt);
        skinSum += sInner + sOuter;
        skinMax = max(skinMax, max(sInner, sOuter));
      }
    }
    float skinAvg = skinSum / 16.0;
    float edgeAlpha = smoothstep(0.05, 0.85, around / 16.0);
    float skinFade = uLightShade == 1
      ? 1.0 - uPullBack * uSkin.a * smoothstep(0.04, 0.85, skinAvg)
      : 1.0 - uPullBack * uSkin.a * skinMax;
    float fade = edgeAlpha * skinFade;
    cover *= fade;
    // Light shades (No.7+): the part-hair share (mixedIn) is already measured pixel by pixel
    // against the colour of the skin or wall beside it, and HAIR_COVER keeps it off skin. Fading
    // it as well left the hair's last few pixels (the hairline at the forehead, roots at the
    // parting, the outer edge) dark under a light colour: a grey outline that reads as a wig.
    // So it only needs coloured hair close by
    mixedIn *= uLightShade == 1 ? smoothstep(0.02, 0.3, around / 16.0) : fade;
  }

  // Light shades (No.7+): the model's mask stops a few pixels short of the real hair, at the
  // forehead hairline, the parting and the outer edge. Under a dark shade nobody sees those
  // pixels; under a light one they are a dark line round the hair, and dark roots. So close to
  // coloured hair, a pixel takes the share of the colour that matches its place between the
  // colour of the skin or wall next to it (none) and the hair's (all). Judged on the picture
  // slightly blurred so camera grain doesn't flicker the edge. A wholly dark pixel there only
  // counts when hair surrounds much of it (the hair's own edge, not an eyebrow or a collar).
  // Right at the edge (edgeWeight), the pixels the mask does count as hair are partly wall or
  // skin too, and lightShade would read that extra brightness as shine: a pale rim just inside
  // the edge, then a darker strip outside it, which together read as a drawn outline. There
  // every pixel is coloured by its share alone (edgeAlpha), so brightness runs smoothly from
  // the new hair colour to the skin or wall.
  float edgeWeight = 0.0;
  float edgeAlpha = 0.0;
  vec3 edgeSwap = vec3(0.0);
  float skinEdge = 0.0;      // see the hair-meets-skin split below
  float skinEdgeShare = 0.0;
  float skinEdgeSupport = 0.0;
  vec3 skinEdgeHair = vec3(0.0);
  float maskSays = max(cover, mixedIn); // the mask's own say, before the rules below
  float edgeBand = 0.0;      // see the brightness cap at the end
  vec3 edgeHairNew = vec3(0.0);
  float edgeSides = 0.0;     // 1: the two sides of the edge were measured
  float edgeInnerY = 0.0;
  vec3 edgeInnerNew = vec3(0.0); // the recoloured hair just inside the edge
  float edgeOuterY = 0.0;
  if (uLightShade == 1 && uGloss == 0 && uPrecise == 1) {
    // (Kept tight: at 1.2% of the head crop, a face close to the camera had the shade reach
    // 30–50 pixels down the forehead as a pale veil)
    vec2 reach = max(5.0 * uTexel, 0.007 / max(uZoneRoi.zw, vec2(0.001)));
    float ring = 0.0;
    vec2 toHair = vec2(0.0); // points from this pixel toward the coloured hair
    for (int i = 0; i < 8; i++) {
      float angle = float(i) * 0.785398 + 0.3927;
      float c = coverAt(uv + vec2(cos(angle), sin(angle)) * reach);
      ring += c;
      toHair += vec2(cos(angle), sin(angle)) * c;
    }
    ring /= 8.0;
    // Further out (1.6x): the soft shadow band under the hairline (part hair, part skin in the hair's
    // shade) lies beyond the near ring, and left as it was it shows as a dark line between the
    // new colour and the lit skin. Only part-hair pixels may use it
    float ringFar = 0.0;
    for (int i = 0; i < 8; i++) {
      float angle = float(i) * 0.785398;
      ringFar += coverAt(uv + vec2(cos(angle), sin(angle)) * reach * 1.6);
    }
    ringFar /= 8.0;
    // Further still, for single fine hairs only: baby hairs where the hairline starts, and the
    // wisps of the sideburns in front of the ears. The model leaves these out, and under a light
    // shade they stay as dark threads on the skin
    float ringStrand = 0.0;
    for (int i = 0; i < 8; i++) {
      float angle = float(i) * 0.785398 + 0.3927;
      ringStrand += coverAt(uv + vec2(cos(angle), sin(angle)) * reach * 2.2);
    }
    ringStrand /= 8.0;
    if (max(max(ring, ringFar), ringStrand) > 0.02) {
      vec4 hairField = nearby(uHairField, uv);
      // The nearest background counts most: forehead skin, not the wall behind the head
      vec4 backField = textureLod(uBackField, uv, 2.0) + 0.5 * textureLod(uBackField, uv, 3.0) + 0.25 * textureLod(uBackField, uv, 4.5);
      if (hairField.a > 0.003 && backField.a > 0.003) {
        vec3 apart = hairField.rgb / hairField.a - backField.rgb / backField.a;
        vec3 soft = textureLod(uFrame, uv, 1.25).rgb;
        vec3 off = soft - backField.rgb / backField.a;
        float distance2 = max(dot(apart, apart), 0.0001);
        float share = clamp(dot(off, apart) / distance2, 0.0, 1.0);

        // Skin. With darker skin in front of a pale wall, forehead skin lies between the wall's
        // colour and the hair's, and by that measure counts as part hair: the shade was painted
        // onto the forehead as a pale band. So a pixel with the wearer's skin colouring is also
        // measured against their skin, and the smaller share counts: lit skin has none.
        // (No outright skin veto: a beige wall has skin's colouring too, and vetoing it brings
        // back the dark outline round the hair; see also faceNear)
        float skinY = max(dot(uSkin.rgb, LUMA), 0.02);
        float softY = max(dot(soft, LUMA), 0.02);
        vec3 tint = soft / softY - uSkin.rgb / skinY;
        // Only next to the face: a beige wall has skin's colouring too, and these rules on the
        // hair's outer edge against it left a pale halo and a jagged edge
        float faceNear = faceAt(uv);
        for (int i = 0; i < 8; i++) {
          float angle = float(i) * 0.785398;
          faceNear = max(faceNear, faceAt(uv + vec2(cos(angle), sin(angle)) * reach * 2.5));
        }
        // (Very dark pixels' colouring says nothing, black hair over the temple passed as skin;
        // and the face mask is coarse, so it fades in gently rather than in visible steps)
        float skinTint = uSkin.a * (1.0 - smoothstep(0.012, 0.05, dot(tint, tint)))
          * smoothstep(0.25, 0.45, softY / skinY) * smoothstep(0.05, 0.5, faceNear);
        vec3 hairNow = hairField.rgb / hairField.a;
        vec3 skinApart = hairNow - uSkin.rgb;
        float shareSkin = clamp(dot(soft - uSkin.rgb, skinApart) / max(dot(skinApart, skinApart), 0.0001), 0.0, 1.0);
        // Skin just under the hair is in its shade, darker than the wearer's lit skin, and so
        // reads as a small share of hair; given that share of a light shade it became a warm
        // beige band along the hairline, the edge of a wig. Small shares measured against the
        // skin count as none
        shareSkin *= smoothstep(0.15, 0.45, shareSkin);
        share = mix(share, min(share, shareSkin), skinTint);
        // The same, sharper (for skin showing between strands) and wider (how much of the
        // surroundings is hair)
        float skinSpan = max(dot(skinApart, skinApart), 0.0001);
        vec3 fineSkin = held; // steadied: grain must not flicker the skin/hair decision
        float shareSkinFine = clamp(dot(fineSkin - uSkin.rgb, skinApart) / skinSpan, 0.0, 1.0);
        float hairOnSkin = shareSkinFine * smoothstep(0.15, 0.45, shareSkinFine);
        float shareSkinWide = clamp(dot(textureLod(uFrame, uv, 3.0).rgb - uSkin.rgb, skinApart) / skinSpan, 0.0, 1.0);
        vec3 stray = off - share * apart;
        float onLine = 1.0 - smoothstep(0.03, 0.15, dot(stray, stray) / distance2);
        float distinct = smoothstep(0.02, 0.08, distance2);
        float nearPart = max(smoothstep(0.03, 0.3, ring), smoothstep(0.08, 0.35, ringFar) * (1.0 - smoothstep(0.5, 0.75, share)));
        // Wholly dark pixels: hair across much of their surroundings, near or a little further out
        // (a sideburn in front of the ear has hair above and behind it; an eyebrow has little)
        float nearDark = smoothstep(0.25, 0.6, max(ring, 0.9 * ringFar));
        float need = mix(nearPart, nearDark, smoothstep(0.6, 0.95, share));
        float alpha = share * smoothstep(0.08, 0.3, share) * onLine * distinct * need;

        // Fine hairs: baby hairs where the hairline starts and the sideburn wisps by the ears.
        // At the try-on's working resolution they rarely show as separate lines; they show as a
        // band of skin a little darker than the skin beyond, which under a light shade reads as
        // uncoloured roots. The blurred picture above (and its damping of small shares) leaves
        // that band alone, so here each pixel takes its own share of hair colour (from the
        // steadied pixel, so camera grain doesn't flicker it). Not where the surroundings are mostly dark
        // (an eyebrow, a collar: dense patches, not sparse hairs), and only for colours on the
        // skin-to-hair line (a freckle or a red mark is off it)
        vec3 backHere = backField.rgb / backField.a;
        vec3 offSharp = held - backHere;
        float shareSharp = clamp(dot(offSharp, apart) / distance2, 0.0, 1.0);
        float shareWide = clamp(dot(textureLod(uFrame, uv, 3.0).rgb - backHere, apart) / distance2, 0.0, 1.0);
        vec3 straySharp = offSharp - shareSharp * apart;
        float onLineSharp = 1.0 - smoothstep(0.04, 0.18, dot(straySharp, straySharp) / distance2);
        float near = smoothstep(0.1, 0.35, ringFar) * smoothstep(0.02, 0.15, ringStrand);
        float strand = shareSharp * smoothstep(0.03, 0.12, shareSharp)
          * (1.0 - smoothstep(0.35, 0.6, shareWide))
          * onLineSharp * distinct * near;
        strand = mix(strand, min(strand, hairOnSkin), skinTint);
        alpha = max(alpha, strand);
        mixedIn = max(mixedIn, alpha);
        // Only within the band where the ring of samples crosses the edge; inside the hair a
        // highlight is hair, however close to the wall's colour
        edgeWeight = (1.0 - smoothstep(0.7, 0.97, ring)) * onLine * distinct;
        edgeAlpha = max(alpha, share * onLine * distinct * smoothstep(0.1, 0.5, cover));
        edgeAlpha = max(edgeAlpha, strand);
        // Hair the mask covers that is as dark as the hair nearby or darker (a sideburn, the hair
        // at the back of the head against the wall). Darker than the hair's average it lies past
        // the hair's end of the colour line, which counted it as off the line: it took only part
        // of the shade, a flat grey patch that flickered with camera grain. It is all hair
        float beyond = dot(off, apart) / distance2; // its place on the line, not capped at 1
        edgeAlpha = max(edgeAlpha, smoothstep(0.65, 0.95, beyond) * smoothstep(0.3, 0.7, cover) * distinct);

        // Skin showing through the hair: a fringe of loose strands over the forehead, which the
        // model marks as hair all over. A light shade painted the skin between the strands as
        // well, a pale veil down the forehead. A pixel that is mostly the wearer's skin, in
        // surroundings that are not mostly hair (inside thick hair, a skin-coloured glint is a
        // highlight), keeps its skin; only its share of hair takes the shade. At the edge of the
        // hair (the ring of samples around it is not all hair) the surroundings don't count:
        // there the mask's soft edge lies over bare skin and half-coloured it, a tan band
        float skinShow = skinTint * (1.0 - smoothstep(0.1, 0.6, shareSkinFine))
          * max(1.0 - smoothstep(0.85, 0.98, ring), 1.0 - smoothstep(0.65, 0.9, shareSkinWide));
        cover *= 1.0 - skinShow;
        mixedIn = mix(mixedIn, hairOnSkin, skinShow);
        edgeAlpha = mix(edgeAlpha, min(edgeAlpha, hairOnSkin), skinTint);

        // Where the hair meets skin, the camera blurs dark hair into the skin over several
        // pixels. Each given its share of a light shade, that blur became a muddy tan band
        // between the shade and the skin: the edge of a wig. So these pixels show either the
        // skin as it is or the new colour, and the boundary between the two is sharpened: under ~20% hair shows skin, from ~45% the shade in full, so the roots along
        // the hairline are covered and the edge is crisp
        skinEdge = skinTint * (1.0 - smoothstep(0.9, 0.99, ring));
        skinEdgeShare = shareSkinFine;
        // Shadowed skin (a temple, under the hairline) looks like part hair by colour alone; it
        // only turns to the shade where the model sees some hair, or hair surrounds much of it
        skinEdgeSupport = max(smoothstep(0.02, 0.25, maskSays), smoothstep(0.4, 0.8, ring));
        // Right against coloured hair (the near ring partly hair), the half-hair pixels the mask
        // stops short of take part of it, so the shade fades into the skin over a pixel or two
        // instead of stopping at a dark traced line. Not further out: that grew a tan band
        skinEdgeSupport = max(skinEdgeSupport, 0.75 * smoothstep(0.12, 0.45, ring));
        vec3 hairOld = hairField.rgb / hairField.a;
        skinEdgeHair = hairOld;
        edgeSwap = lightShade(hairOld, hairOld, hairOld, 1.0) - hairOld;
        edgeHairNew = hairOld + edgeSwap;
        edgeBand = 1.0 - smoothstep(0.85, 0.99, ring);
        // The two sides of the edge, a little way off: the hair just inside it (recoloured) and
        // the skin or wall just outside it (as it is). The brightness cap at the end holds the
        // edge between them
        if (dot(toHair, toHair) > 1e-4) {
          vec2 across = normalize(toHair) * reach * 1.2;
          vec3 inner = textureLod(uFrame, uv + across, 2.5).rgb;
          edgeInnerNew = lightShade(inner, inner, inner, 1.0);
          edgeInnerY = dot(edgeInnerNew, LUMA);
          edgeOuterY = dot(textureLod(uFrame, uv - across, 2.5).rgb, LUMA);
          edgeSides = 1.0;
        }
      }
    }
  }

  // No.7–9 (?oldLift only): a pixel the mask counts as partly hair takes the shade more fully
  float coverRaw = cover;
  if (uLiftShade == 1) cover = smoothstep(0.05, 0.55, cover);

  if (uProbe == 1) {
    // Test harness: r = how much of the pixel is coloured, g = the picture's brightness
    outColour = vec4((cover + (1.0 - cover) * mixedIn) * uStrength, y, 0.0, 1.0);
    return;
  }

  if (vUv.x < uSplit || max(cover, mixedIn) * uStrength < 0.004) {
    outColour = vec4(source, 1.0);
    return;
  }

  // Grey regrowth: zones that are brighter and more washed-out than the rest of the
  // hair are toned down, so they take the colour the way the rest does
  float zone = uGloss == 0 ? texture(uZone, (uv - uZoneRoi.xy) * uZoneRoi.zw).r : 1.0;

  // The part of the pixel that isn't recoloured outright: swap the hair mixed into it
  // from the hair's old colour to its new one
  vec3 rest = source;
  if (mixedIn > 0.004) {
    vec4 hairField = nearby(uHairField, uv);
    if (hairField.a > 0.003) {
      vec3 hairOld = hairField.rgb / hairField.a;
      float yHair = min(dot(hairOld, LUMA) * zone, uEdgeCap);
      vec4 toneHair = texture(uLut, vec2(yHair * (255.0 / 256.0) + 0.5 / 256.0, 0.5));
      vec3 hairNew = toneHair.rgb;
      if (uLightShade == 1) hairNew = lightShade(hairOld, hairOld, hairOld, 1.0);
      else if (uLiftShade == 1) hairNew = liftToShade(hairOld, uShadeRgb, uHairMeanLin);
      else if (uNatural == 1) hairNew = natural(hairOld);
      rest = clamp(source + mixedIn * uStrength * (hairNew - hairOld), 0.0, 1.0);
    }
  }

  if (uGloss == 0) {
    yTone *= zone;
    // A pixel on the hair's edge is part hair, part background. Against a bright
    // background that mix reads as very bright hair and would be painted as shine,
    // leaving a pale outline; hold edge pixels to ordinary lit-hair brightness instead
    yTone = mix(min(yTone, uEdgeCap), yTone, smoothstep(0.5, 0.95, cover));
  }
  vec4 tone = texture(uLut, vec2(yTone * (255.0 / 256.0) + 0.5 / 256.0, 0.5));

  vec3 colour;
  if (uLightShade == 1) {
    // Keep real strands, shadows, and highlights visible at the edge instead of flattening
    // into a solid border colour.
    float sure = smoothstep(0.4, 0.95, cover);
    // (No extra blur against grain: "held" already takes it out, and blurring dulled the strands)
    vec3 fine = held;
    vec3 base = textureLod(uFrame, uv, 1.75).rgb;
    // The lightest shade (No.9) lifts dark hair so far that its strands' light and shade came out
    // too faint to show the hairstyle. Extra detail, read from a slightly blurred picture: strands
    // are several pixels wide and survive the blur, camera grain doesn't (boosting the sharp
    // detail as well more than doubled the grain-made flicker). Added above and below each
    // strand's base, so the shade's colour is unchanged
    if (uDetailBoost > 0.0) fine = clamp(fine + (textureLod(uFrame, uv, 0.9).rgb - base) * uDetailBoost, 0.0, 1.0);
    colour = lightShade(source, fine, base, sure);
  } else if (uNatural == 1) {
    if (uLiftShade == 1) {
      // A pixel at the hair's edge is partly wall or skin, which is brighter than the hair, and
      // liftToShade would read that as brightly lit hair: a pale outline. Edge pixels take their
      // brightness from the hair around them instead; surely-hair pixels use their own
      vec4 hairField = nearby(uHairField, uv);
      vec3 around = hairField.a > 0.003 ? hairField.rgb / hairField.a : source;
      vec3 lit = mix(around, source, smoothstep(0.6, 0.95, coverRaw));
      colour = liftToShade(lit, uShadeRgb, uHairMeanLin);
    } else {
      colour = natural(source);
    }
  } else if (uGloss == 1) {
    float lift = (tone.a - 0.5) * 0.5;
    colour = source * (1.0 + lift / max(y, 0.04));
  } else {
    colour = tone.rgb * (1.0 + clamp(detail, -0.3, 0.4));
  }

  // Too bright to show: ease toward white rather than clip one channel
  float lightness = dot(colour, LUMA);
  float peak = max(colour.r, max(colour.g, colour.b));
  if (peak > 1.0) {
    colour = mix(vec3(lightness), colour, clamp((1.0 - lightness) / max(peak - lightness, 0.0001), 0.0, 1.0));
  }

  vec3 result = mix(rest, clamp(colour, 0.0, 1.0), cover * uStrength);
  if (edgeWeight > 0.0) result = mix(result, clamp(source + edgeAlpha * uStrength * edgeSwap, 0.0, 1.0), edgeWeight);
  if (skinEdge > 0.004 && vUv.x >= uSplit) {
    // The skin side shows the pixel as it is (reconstructing the skin under the hair magnified
    // small errors in the coarse local hair colour into visible blocks)
    // Each pixel here becomes a blend of its two real neighbours: itself (the skin side) and the
    // recoloured hair just inside the edge, by its share of hair, sharpened so the change from
    // hair to skin takes as few pixels as it can. Then the edge has no colour of its own to show
    // as a line. (Tried before: the whole pixel recoloured as hair and held to lit-hair
    // brightness gave every pixel the same flat grey-beige, a light line; the flat average shade,
    // a matte strip; the shade's change added on top of skin, an orange-tan band)
    float hairShare = smoothstep(0.12, 0.7, skinEdgeShare) * skinEdgeSupport;
    vec3 hairSide = edgeSides > 0.0 ? edgeInnerNew : clamp(skinEdgeHair + edgeSwap, 0.0, 1.0);
    vec3 split = mix(held, hairSide, hairShare * uStrength);
    // (Not on pixels that are nearly all hair: they keep their proportional share, which is
    // nearly all the shade anyway)
    result = mix(result, split, skinEdge * (1.0 - smoothstep(0.8, 0.95, skinEdgeShare)));
  }
  if (edgeBand > 0.0) {
    // At the hair's edge a pixel is part hair, part skin or wall, and its extra brightness came
    // out as shine: a pale line traced round the hair, lighter than the shade on one side and the
    // skin on the other. An edge pixel is held to no brighter than the brighter of the
    // recoloured hair just inside it and the skin or wall just outside it (the average shade
    // over a wider area was too light a limit beside shadowed hair at the temple), so the edge
    // is only a change from one side to the other, never a line of its own. (Not also held to
    // no darker: lifting a dark pixel keeps its warm hue, and dark strands turned orange-brown)
    float yResult = dot(result, LUMA);
    float sides = edgeSides > 0.0 ? max(edgeInnerY, edgeOuterY) * 1.03 : dot(edgeHairNew, LUMA) * 1.04;
    // (Never below the pixel's own brightness, so skin or a wall left as it is stays so. No
    // separate "was it recoloured" test: beside a pale wall the shade barely changes a pixel, and
    // that test switched on and off with camera grain, a flickering outline)
    float cap = max(y, sides);
    if (yResult > cap) result = mix(result, result * (cap / yResult), edgeBand);
  }
  outColour = vec4(result, 1.0);
}`;
