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
 *     picture has not moved. Light-shade coverage follows image-measured head
 *     movement before blending, including the skin boundary used by COMPOSITE.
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
uniform int uLightMode;   // 1 while a light shade (No.7+) is worn: see lightCover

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
    if (uLightMode == 1) mixedIn *= skinKeep;
  }

  return vec2(cover, mixedIn);
}

/*
 * Light shades only (No.7 and lighter, precise pipeline). A light shade shows every mask
 * mistake that a dark one hides:
 *  - Hair the model missed right beside hair it found (the fringe, sideburns, hair above the
 *    ears) stays dark. A pixel within about 8 picture pixels of sure hair (uGrowLod), coloured
 *    like the hair there, and neither skin-coloured nor like the background around it, is
 *    covered too.
 *  - Colour on the wall. Where the model sees no hair at all (under 0.1) and the pixel is the
 *    colour of the background around it, nothing is covered.
 */
uniform float uGrowLod;

float lightCover(float cover, float model, float localSupport, vec3 source, vec2 uv) {
  vec4 hairNear = textureLod(uHairField, uv, uGrowLod);
  vec4 hairField = nearby(uHairField, uv);
  vec4 backField = nearby(uBackField, uv);
  if (hairField.a < 0.003 || backField.a < 0.003) return cover;
  vec3 hairHere = hairField.rgb / hairField.a;
  vec3 backHere = backField.rgb / backField.a;
  vec3 apart = hairHere - backHere;
  float distance2 = max(dot(apart, apart), 0.0001);
  vec3 off = source - backHere;
  // 0: exactly the background colour. 1: as far from it as the hair is
  float unlikeBack = sqrt(dot(off, off) / distance2);
  // Only where hair and background are told apart by colour
  float distinct = smoothstep(0.05, 0.14, distance2);

  if (hairNear.a > 0.003) {
    vec3 hairLocal = hairNear.rgb / hairNear.a;
    float near = smoothstep(0.03, 0.2, hairNear.a);
    float match = 1.0 - smoothstep(0.06, 0.14, length(source - hairLocal));
    float y = dot(source, LUMA);
    float skinY = max(dot(uSkin.rgb, LUMA), 0.02);
    vec3 tint = source / max(y, 0.02) - uSkin.rgb / skinY;
    float skinLike = (1.0 - smoothstep(0.012, 0.05, dot(tint, tint))) * smoothstep(uSkinVeto.x, uSkinVeto.y, y / skinY);
    float grow = near * match * distinct * smoothstep(0.35, 0.6, unlikeBack) * (1.0 - uSkin.a * skinLike);
    // Matching hair colour alone must not expand a coloured silhouette onto a nearby
    // dark object. Require some current model evidence; softly sampled local support
    // preserves thin tips without stamping the raw 256px mask's steps onto the edge.
    grow *= smoothstep(0.01, 0.12, max(model, localSupport));
    cover = max(cover, grow);
  }

  return cover * (1.0 - (1.0 - smoothstep(0.05, 0.1, model)) * distinct * (1.0 - smoothstep(0.25, 0.5, unlikeBack)));
}`;

/*
 * Precise pipeline: the strand-level mask, the coverage decision, and the
 * steadying against the previous frame. Output: r = coverage, g = brightness,
 * b = share of hair mixed into the rest of the pixel, a = nearby skin (light shades).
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
uniform mat3 uHistoryTransform; // current frame uv -> previous frame uv, measured from the source image
uniform float uHistoryConfidence; // 0: no reliable correspondence; do not reuse light-shade coverage
uniform float uFeather;         // same ring radius used by COMPOSITE, in source pixels
uniform vec2 uTexel;
${HAIR_COVER}

in vec2 vUv;
out vec4 outSteady;

// The same skin-adjacency test used by COMPOSITE. In light mode it is stored here
// with the mask, so a fresh, unsmoothed skin test cannot move the final hairline.
float nearbySkinAt(vec2 uv) {
  vec3 c = textureLod(uFrame, uv, 1.0).rgb;
  float y = max(dot(c, LUMA), 0.02);
  float skinY = max(dot(uSkin.rgb, LUMA), 0.02);
  vec3 tint = c / y - uSkin.rgb / skinY;
  float brightness = y / skinY;
  return (1.0 - smoothstep(0.012, 0.05, dot(tint, tint))) * smoothstep(0.62, 0.8, brightness) * (1.0 - smoothstep(1.7, 2.1, brightness));
}

void main() {
  vec3 source = texture(uFrame, vUv).rgb;

  // The region's rule, applied to this exact pixel: the mask at full sharpness
  vec4 fit = textureLod(uFit, vUv, uFitLod);
  float matte = clamp(dot(fit.rgb, source - 0.5) + fit.a, 0.0, 1.0);
  // The rule is only a guide for where the model is unsure. Where the model sees no hair
  // anywhere near, there is none here, however hair-coloured the pixel. Where it is sure,
  // the pixel is hair whatever its colour: a grey strand, or a glint of light on black hair
  matte = min(matte, smoothstep(0.02, 0.2, textureLod(uMomentA, vUv, 2.0).a));
  // (Light shades: a softer rule from a slightly smoothed mask. Read sharp, the 256 px mask's
  // steps show along the edge of a light colour)
  float sure = uLightMode == 1
    ? smoothstep(0.85, 0.98, textureLod(uMomentA, vUv, 1.0).a)
    : smoothstep(0.8, 0.95, textureLod(uMomentA, vUv, 0.0).a);
  matte = max(matte, sure);
  vec2 decided = hairCover(matte, textureLod(uMomentA, vUv, 1.0).a, source, vUv);
  float cover = decided.x;
  if (uLightMode == 1) cover = lightCover(cover, textureLod(uMomentA, vUv, 0.0).a, textureLod(uMomentA, vUv, 1.0).a, source, vUv);
  float y = dot(source, LUMA);

  // Has the picture changed here since the last frame? Compared slightly blurred, so
  // camera grain doesn't count as movement; and over a wider area too, so the colour's edge
  // counts as moving when what is beside it moves (else it would hold its old place)
  vec3 change = textureLod(uFrame, vUv, 1.5).rgb - textureLod(uPrevFrame, vUv, 1.5).rgb;
  vec3 changeWide = textureLod(uFrame, vUv, 3.5).rgb - textureLod(uPrevFrame, vUv, 3.5).rgb;
  float moved = smoothstep(0.015, 0.05, max(abs(dot(change, LUMA)), 2.0 * abs(dot(changeWide, LUMA))));
  float keep = uHold * (1.0 - moved);

  vec4 before = texture(uPrevSteady, vUv);
  // Colour builds up steadily but leaves at once, e.g. when a hand comes across
  float keepCover = cover < before.r - 0.2 ? 0.0 : keep;
  if (uLightMode == 0) {
    outSteady = vec4(mix(cover, before.r, keepCover), mix(y, before.g, keep), mix(decided.y, before.b, keep), 1.0);
    return;
  }

  // Compare the same part of the head across frames. Never interpolate the
  // transform by confidence: that would put history between the old and new head.
  vec2 previousUv = (uHistoryTransform * vec3(vUv, 1.0)).xy;
  bool inside = all(greaterThanEqual(previousUv, vec2(0.0))) && all(lessThanEqual(previousUv, vec2(1.0)));
  float confidence = inside ? clamp(uHistoryConfidence, 0.0, 1.0) : 0.0;
  vec4 aligned = texture(uPrevSteady, clamp(previousUv, vec2(0.0), vec2(1.0)));
  vec3 residual = abs(textureLod(uFrame, vUv, 1.5).rgb - textureLod(uPrevFrame, previousUv, 1.5).rgb);
  vec3 residualWide = abs(textureLod(uFrame, vUv, 3.5).rgb - textureLod(uPrevFrame, previousUv, 3.5).rgb);
  // RGB differences also reject an occluder that has the hair's brightness but a
  // different colour. A wide check releases history near a changing silhouette.
  float localChange = max(dot(residual, LUMA), 0.65 * max(residual.r, max(residual.g, residual.b)));
  float wideChange = max(dot(residualWide, LUMA), 0.65 * max(residualWide.r, max(residualWide.g, residualWide.b)));
  float changed = smoothstep(0.015, 0.05, max(localChange, 2.0 * wideChange));
  float keepAligned = uHold * confidence * (1.0 - changed);
  // No reliable match with the last frame (the tracker gives up easily, on a small nod or a
  // soft picture): rather than drop the history and let the edge flicker with every wobble of
  // the model, hold it the way the darker shades do, in place, wherever the picture here has
  // not changed
  if (confidence <= 0.0) {
    aligned = before;
    keepAligned = keepCover;
  }
  // A newly clear background pixel cannot retain a coloured trail, even when
  // its colour happens to resemble hair and the image match is ambiguous.
  if (cover < 0.02 && textureLod(uMomentA, vUv, 2.0).a < 0.02) keepAligned = 0.0;

  float skin = 0.0;
  if (uSkin.a > 0.0 && uFeather > 0.0 && max(max(cover, decided.y), max(aligned.r, aligned.b) * keepAligned) > 0.004) {
    for (int i = 0; i < 8; i++) {
      float angle = float(i) * 0.785398;
      vec2 at = vUv + vec2(cos(angle), sin(angle)) * uFeather * uTexel;
      skin = max(skin, nearbySkinAt(at));
    }
  }

  // Brightness keeps its existing history exactly; only mask channels follow
  // the head. Shade targets, lift, strength and colour rendering are unchanged.
  outSteady = vec4(
    mix(cover, aligned.r, keepAligned),
    mix(y, before.g, keep),
    mix(decided.y, aligned.b, keepAligned),
    mix(skin, aligned.a, keepAligned)
  );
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
uniform float uEdgeCapL;   // OKLab lightness of the wearer's well-lit hair (70th percentile)
uniform float uLightDenoise;// 0–0.7: how much camera grain to smooth out of the strand detail (dark hair)
uniform float uPullBack;   // how far the soft edge pulls back where skin is next to it
uniform int uProbe;        // test harness only (/try-on-test): output coverage and brightness, not colour
uniform float uFeather;    // soft outer edge, in frame pixels
uniform vec2 uTexel;       // one frame pixel, in uv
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
  vec3 c = textureLod(uFrame, uv, 1.0).rgb;
  float y = max(dot(c, LUMA), 0.02);
  float skinY = max(dot(uSkin.rgb, LUMA), 0.02);
  vec3 tint = c / y - uSkin.rgb / skinY;
  float brightness = y / skinY;
  return (1.0 - smoothstep(0.012, 0.05, dot(tint, tint))) * smoothstep(0.62, 0.8, brightness) * (1.0 - smoothstep(1.7, 2.1, brightness));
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
  // (Grainy dark hair gives back less of its detail where it is darkest, where it is mostly
  // noise; its lit strands keep theirs)
  float gain = uLightDetail * mix(1.0 - 0.5 * uLightDenoise, 1.0, smoothstep(0.12, 0.3, base));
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
  float detail;  // strand detail to give back afterwards (fallback only)
  float steadySkin = 0.0;
  if (uPrecise == 1) {
    vec4 steady = texture(uSteady, uv);
    cover = steady.r;
    yTone = steady.g;
    mixedIn = steady.b;
    steadySkin = steady.a;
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

  // (Light shades decide their own edge further down, from the mask as it is here)
  float coverSolid = cover;
  if (uNatural == 1 && uFeather > 0.0 && max(cover, mixedIn) > 0.004) {
    // Soft outer edge: colour fades out over uFeather pixels toward the edge of the hair,
    // so flyaways blend in, and pulls back further where skin is right next to it
    // (forehead, temples, ears)
    float around = 0.0;
    bool settledSkin = uPrecise == 1 && uLightShade == 1;
    float skin = settledSkin ? steadySkin : 0.0;
    for (int i = 0; i < 8; i++) {
      float angle = float(i) * 0.785398;
      vec2 at = uv + vec2(cos(angle), sin(angle)) * uFeather * uTexel;
      around += coverAt(at);
      if (uSkin.a > 0.0 && !settledSkin) skin = max(skin, skinLikeAt(at));
    }
    // (uPullBack: 0.75 for most shades. Light shades pull back less: a light shade leaves any
    // hair tip it misses at the fringe and temples visibly dark. The skin test in HAIR_COVER
    // still keeps it off skin)
    float fade = smoothstep(0.1, 0.8, around / 8.0) * (1.0 - uPullBack * uSkin.a * skin);
    // Real partial strands have nearby coverage or their own credible coverage.
    // A detached mixed-pixel fringe has neither. Fade that fringe without applying
    // the skin pull-back a second time or reducing the solid hair's colour.
    float strandSupport = smoothstep(0.025, 0.3, max(around / 8.0, cover * 0.5));
    cover *= fade;
    if (uLightShade == 1) mixedIn *= strandSupport;
    else mixedIn *= fade;
  }

  // No.7–9: a pixel the mask counts as partly hair takes the shade more fully, as most of it is
  // hair. Blending a light shade half-and-half with the dark hair beneath leaves a dark rim round
  // the hair and dark tips; a dark shade hides that, so No.1–6 keep the plain soft edge
  float coverRaw = cover;
  if (uLiftShade == 1) cover = smoothstep(0.05, 0.55, cover);

  // Light shades (No.7 and lighter). A light colour shows both edge mistakes a dark one hides:
  // hair at the edge left part-coloured reads as a dark outline, and skin or wall at the edge
  // coloured as if it were hair reads as a pale one. So near the edge of the hair the amount of
  // colour comes from the pixel itself: where it sits between the colour of the background
  // beside it (none) and of the hair beside it (all). Hair at the edge is coloured in full,
  // skin and wall are not, and a pixel that is part of each takes its share. Away from the
  // edge, and wherever hair and background can't be told apart by colour, nothing changes.
  if (uNatural == 1 && uLightMode == 1 && uLightShade == 1 && uGloss == 0) {
    float allowed = clamp(cover + (1.0 - cover) * mixedIn, 0.0, 1.0);
    // The mask's own say, before the soft outer edge and the pull-back from skin
    float support = clamp(coverSolid + (1.0 - coverSolid) * mixedIn, 0.0, 1.0);

    // How much coloured hair lies close by: within about 1/75 of the head crop (the grey-zone
    // grid covers that crop), so the reach grows as the face comes nearer the camera, and
    // never less than 9 picture pixels
    vec2 reach = max(9.0 * uTexel, 0.013 / max(uZoneRoi.zw, vec2(0.001)));
    float ring = 0.0;
    for (int i = 0; i < 8; i++) {
      float angle = float(i) * 0.785398 + 0.3927;
      ring += coverAt(uv + vec2(cos(angle), sin(angle)) * reach);
    }
    ring /= 8.0;

    if (vUv.x < uSplit || max(max(allowed, support), ring) * uStrength < 0.004) {
      outColour = uProbe == 1 ? vec4(0.0, y, 0.0, 1.0) : vec4(source, 1.0);
      return;
    }

    // The pixel recoloured as hair, strand detail and all
    vec3 fine = mix(source, textureLod(uFrame, uv, 1.0).rgb, 0.5 * uLightDenoise);
    vec3 target = clamp(lightShade(source, fine, textureLod(uFrame, uv, 1.25).rgb, smoothstep(0.5, 0.95, cover)), 0.0, 1.0);

    // The hair beside it, and what recolouring does to that
    vec4 hairField = nearby(uHairField, uv);
    bool hasHair = hairField.a > 0.003;
    vec3 hairHere = source;
    vec3 swap = vec3(0.0);
    if (hasHair) {
      hairHere = hairField.rgb / hairField.a;
      swap = lightShade(hairHere, hairHere, hairHere, 1.0) - hairHere;
    }

    vec3 rest = clamp(source + mixedIn * uStrength * swap, 0.0, 1.0);
    vec3 result = mix(rest, target, cover * uStrength);
    float applied = allowed;

    vec4 backField = nearby(uBackField, uv);
    if (hasHair && backField.a > 0.003) {
      // The nearest background counts most: forehead skin, not the wall behind the head
      vec4 localBack = textureLod(uBackField, uv, 1.0);
      vec3 backHere = backField.rgb / backField.a;
      backHere = mix(backHere, localBack.rgb / max(localBack.a, 0.003), smoothstep(0.003, 0.05, localBack.a));

      vec3 apart = hairHere - backHere;
      // Judged on the picture slightly blurred: on the sharp one, camera grain alone moves a
      // pixel's share from frame to frame, and under a light colour that shows as a flicker
      // all along the edge of the hair
      vec3 off = textureLod(uFrame, uv, 2.0).rgb - backHere;
      float distance2 = max(dot(apart, apart), 0.0001);
      // 0: the background's colour. 1: the hair's (or beyond it: darker hair still)
      float share = clamp(dot(off, apart) / distance2, 0.0, 1.0);
      vec3 stray = off - share * apart;
      float onLine = 1.0 - smoothstep(0.03, 0.15, dot(stray, stray) / distance2);
      float distinct = smoothstep(0.02, 0.08, distance2);
      float ready = smoothstep(0.003, 0.025, min(hairField.a, backField.a));

      // Only near the edge of the hair: inside it, a highlight or a grey strand that happens
      // to be the background's colour is still hair
      float edge = 1.0 - smoothstep(0.7, 0.98, min(ring, coverSolid));

      float trust = distinct * ready * onLine * edge;
      // The mask stops a few pixels short of the hair along the hairline (the face mask holds
      // it back). The pixels it leaves, part hair and part skin, are darker than the skin and
      // far darker than the new colour, and show as a thin dark line between the two. So right
      // beside coloured hair a pixel takes its share of the colour whether the mask reached it
      // or not. (A small share is skin in shadow, not hair, and counts for little.)
      // Only part-hair pixels, though: something wholly dark that the mask left out beside
      // the hair is an eyebrow or a collar
      float joined = smoothstep(0.06, 0.45, ring) * (1.0 - smoothstep(0.6, 0.95, share));
      // Wholly dark pixels with coloured hair across nearly half of what surrounds them are
      // the hair's own edge: its underside along the hairline, or its outer edge where the
      // mask trails a moving head. (An eyebrow or collar beside the hair has far less of it
      // around.) Left alone they ring a light colour with a dark line
      joined += smoothstep(0.3, 0.65, ring) * smoothstep(0.6, 0.95, share);
      float alpha = share * smoothstep(0.1, 0.35, share) * max(smoothstep(0.1, 0.5, support), joined);
      // All hair: recoloured with its own detail. Part hair: only the hair in it changes colour
      vec3 change = mix(swap, target - source, smoothstep(0.6, 0.95, share));
      vec3 matted = clamp(source + alpha * uStrength * change, 0.0, 1.0);
      result = mix(result, matted, trust);
      applied = mix(applied, alpha, trust);
    }

    outColour = uProbe == 1 ? vec4(applied * uStrength, y, 0.0, 1.0) : vec4(result, 1.0);
    return;
  }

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
    // Base: the picture slightly blurred (about 2 picture pixels), its light and shade without
    // strands. Grainy dark hair (uLightDenoise) reads its detail a little smoother
    vec3 fine = mix(source, textureLod(uFrame, uv, 1.0).rgb, 0.5 * uLightDenoise);
    colour = lightShade(source, fine, textureLod(uFrame, uv, 1.25).rgb, smoothstep(0.5, 0.95, cover));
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

  outColour = vec4(mix(rest, clamp(colour, 0.0, 1.0), cover * uStrength), 1.0);
}`;
