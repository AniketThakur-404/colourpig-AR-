# Hair colour try-on: technical report (light-shade realism, No.7–No.9)

**What this covers.** How the ColourPig hair try-on segments, masks and recolours hair, with the exact code, and why No.7, No.8 and No.9 render differently from No.4–No.6. This is a read-only report. No source code was changed to write it.

**Which code it describes.** The working tree on `main` at commit `c47d667`, **plus uncommitted edits** in three files:

- `src/lib/ar/hair-shaders.ts`
- `src/lib/ar/hair-try-on-engine.ts`
- `src/lib/ar/shade-profiles.ts`

Those edits add the separate No.7–9 render path (`liftToShade`). All line numbers below refer to the working tree. If the symptoms were seen on a build from `c47d667` (without the edits), No.7–9 go through a different path. Section 5.3 covers that case.

**About the analysis.** Sections 1–9 describe what the code does. The last section, "Likely causes of each symptom", is my reading of the code. I did not confirm it by rendering frames.

---

## Summary

- **No.1–No.6** are drawn by `natural()`, a colour transfer in OKLab. The hair's mean lightness moves only **20%** of the way toward the swatch (`lift: 0.2`). Every pixel keeps its own lightness offset, the hue is set to the swatch's, and the result is mixed back over the original at **75%** (`strength: 0.75`). So 25% of the original pixel, texture included, always shows through. This is why No.4–6 look real.
- **No.7, No.8 and No.9** are drawn by `liftToShade()` (uncommitted). It works in linear light, with five differences from the path above:
  1. It moves the hair's mean luminance **all the way** to the catalogue hex (`#BE966C`, `#D2A982`, `#E3C9AD`).
  2. It gives every pixel **the swatch's exact chromaticity**.
  3. It compresses strand contrast to the power **0.8**.
  4. It is composited at **100%**, because `uMix` is not applied.
  5. Three things only apply to these shades:
     - the edge coverage is **hardened** with `smoothstep(0.05, 0.55, cover)`;
     - any pixel with coverage under 0.95 takes its brightness from a **heavily blurred average of the nearby hair** instead of its own;
     - the feather pulls back **less** near skin.
- **The target is too bright.** The No.7 target luminance (`#BE966C`, linear Y 0.345, OKLab L 0.70) is **4.3×** the luminance of the brand's own measured on-model median for No.7 (`#6B4A2B`, Y 0.080, L 0.44). For No.8 it is 3.6×, and for No.9 2.6×. The file header of `shade-profiles.ts` warns that swatch tones painted on hair look "flat, wig-like".
- **Some measured inputs are unused by dye shades.** The tone lookup table (built from the measured on-model `WORN_TONES`), the scene exposure/tint and the grey-regrowth zones are all computed every frame. None of them affects shades No.1–9: the LUT colour is only used when `uNatural == 0`, and every dye shade has `uNatural == 1`.

---

## 1. Stack

| Item | What is used |
|---|---|
| Framework | **Next.js 16.3.8**, **React 19.2.8**, TypeScript. The try-on is client-only: it is loaded with `next/dynamic(..., { ssr: false })` in `src/components/ar/hair-try-on.tsx` and opened as a modal (`src/components/ar/hair-try-on-modal.tsx`). |
| Rendering | **Raw WebGL2** with hand-written GLSL ES 3.00 (`#version 300 es`) full-screen passes. **Not Three.js**: `three` and `@react-three/fiber` are in `package.json` but not used by the try-on. **Canvas 2D** is used only on the CPU side: a 256×256 head crop fed to the model and read back for measurement, and a 48×48 thumbnail for scene light. **No CSS filters** on the output (the only `filter:` is a greyscale toggle in the dev test grid). |
| Segmentation | **`@mediapipe/tasks-vision` 0.10.17**, `ImageSegmenter`, model **`selfie_multiclass_256x256.tflite`**. The wasm and model are self-hosted under `public/mediapipe/` and cached for a year (see `next.config.ts`). GPU delegate, with a CPU fallback if the GPU fails or returns garbage. |
| Other ML / AR SDKs | None. No TensorFlow.js, Banuba, DeepAR or face mesh. |
| Inputs | **Both live camera and photo upload.** Camera: `getUserMedia`, ideal 1280×720 at 30 fps, front or back camera. Photo: any image, decoded upright, longest side capped at 1600 px. A dev-only test grid at `/try-on-test` renders every shade on fixed photos. |

`src/lib/ar/hair-try-on-engine.ts` lines 51–62:

```ts
const WASM_PATH = "/mediapipe/0.10.17/wasm";
const MODEL_URL = "/mediapipe/models/selfie_multiclass_256x256.tflite";
const MODEL_BYTES = 16_371_837;

/** The model's input and output size, in pixels */
const MASK = 256;
const MASK_PIXELS = MASK * MASK;
/**
 * How many frames late the camera is shown (one frame is about 33 ms, too little to notice).
 * The wait lets each picture's mask be checked against the next frame before it is drawn.
 */
const CAMERA_DELAY = 1;
```

Camera request:

`src/lib/ar/hair-try-on-engine.ts` lines 837–843:

```ts
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        // 30 frames a second is all the try-on uses; some phones would otherwise send 60
        video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      });
```

Photo path (the model runs three times to tighten the head crop):

`src/lib/ar/hair-try-on-engine.ts` lines 901–924:

```ts
  async showPhoto(file: Blob): Promise<boolean> {
    const request = ++this.request;
    const picture = await decodePhoto(file);

    const scale = Math.min(1, PHOTO_MAX / Math.max(picture.width, picture.height));
    const photo = document.createElement("canvas");
    photo.width = Math.max(1, Math.round(picture.width * scale));
    photo.height = Math.max(1, Math.round(picture.height * scale));
    const ctx = photo.getContext("2d", { alpha: false })!;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(picture, 0, 0, photo.width, photo.height);
    if ("close" in picture) picture.close();

    await this.load();
    if (this.destroyed || request !== this.request) return false;

    this.stopSource();
    this.setSource({ kind: "photo", element: photo, width: photo.width, height: photo.height, mirror: false });

    // Three passes: the first finds the head, the next two re-run on the tightened crop
    for (let pass = 0; pass < 3; pass++) this.analyse(false, true);
    this.requestDraw();
    return true;
  }
```

---

## 2. Hair segmentation and mask processing

### 2.1 Model, input and output

- **Model.** MediaPipe *selfie multiclass 256×256*. Classes are read by name at start-up: `hair` (default index 1), `body-skin` (2), `face-skin` (3), plus background, clothes and others.
- **Input.** A **256×256 square crop around the head** drawn into `roiCanvas`, not the full frame. The crop is 1.55× the bounding box of hair plus face, with a minimum of 30% of the frame's short side. It is re-centred only when the head drifts more than 13% of the crop or the size changes more than about 26% (`trackHead`, lines 1693–1734). At start, the crop is the whole frame, padded square.
- **Output.** **Soft per-class confidence masks** (`outputConfidenceMasks: true`, `outputCategoryMask: false`): float 0–1 at 256×256. The mask is **not binary**.
- **Threshold.** `maskThreshold = 0.3` (in `tuning.ts`). It is applied in the shader as `smoothstep(0.13, 0.55, matte)`, see 2.4.
- **Timing.** On camera frames the model is started on frame *n* and read on frame *n+1*. The picture is shown one frame late (`CAMERA_DELAY = 1`), so the mask matches the picture on screen.

`src/lib/ar/hair-try-on-engine.ts` lines 543–587:

```ts
  private async initialise(onProgress?: (fraction: number) => void) {
    this.setUpGraphics();

    const [vision, model] = await Promise.all([import("@mediapipe/tasks-vision"), fetchModel(onProgress)]);
    const fileset = await vision.FilesetResolver.forVisionTasks(WASM_PATH);
    const create = (delegate: "GPU" | "CPU") =>
      vision.ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetBuffer: model, delegate },
        runningMode: "VIDEO",
        outputConfidenceMasks: true,
        outputCategoryMask: false,
      });

    let segmenter: ImageSegmenter;
    try {
      segmenter = await create("GPU");
      this.delegate = "GPU";
      // Some phone GPUs run the model without complaint but hand back blank or garbage masks
      if (!this.answersSensibly(segmenter)) {
        segmenter.close();
        segmenter = await create("CPU");
        this.delegate = "CPU (GPU answered wrongly)";
      }
    } catch {
      // Phones and browsers without usable GPU inference fall back to the processor
      segmenter = await create("CPU");
      this.delegate = "CPU (GPU failed to start)";
    }

    if (this.destroyed) {
      segmenter.close();
      return;
    }

    const labels = segmenter.getLabels().map((label) => label.toLowerCase());
    const find = (name: string, fallback: number) => {
      const index = labels.indexOf(name);
      return index >= 0 ? index : fallback;
    };
    this.hairIndex = find("hair", 1);
    this.bodyIndex = find("body-skin", 2);
    this.faceIndex = find("face-skin", 3);
    this.segmenter = segmenter;
    onProgress?.(1);
  }
```

Crop and run:

`src/lib/ar/hair-try-on-engine.ts` lines 1179–1218:

```ts
  private analyse(steady: boolean, measure: boolean, later = false) {
    const source = this.source;
    const segmenter = this.segmenter;
    if (!source || !segmenter) return;

    // Draw the crop; anything past the picture's edge stays black
    const { roi, roiCtx } = this;
    const scale = MASK / roi.size;
    const sx0 = Math.max(0, roi.x);
    const sy0 = Math.max(0, roi.y);
    const sx1 = Math.min(source.width, roi.x + roi.size);
    const sy1 = Math.min(source.height, roi.y + roi.size);
    roiCtx.fillStyle = "#000";
    roiCtx.fillRect(0, 0, MASK, MASK);
    if (sx1 - sx0 < 1 || sy1 - sy0 < 1) return;
    const dx = (sx0 - roi.x) * scale;
    const dy = (sy0 - roi.y) * scale;
    const dw = (sx1 - sx0) * scale;
    const dh = (sy1 - sy0) * scale;
    roiCtx.drawImage(source.element, sx0, sy0, sx1 - sx0, sy1 - sy0, dx, dy, dw, dh);
    this.filled = {
      x0: clamp(Math.ceil(dx), 0, MASK),
      y0: clamp(Math.ceil(dy), 0, MASK),
      x1: clamp(Math.floor(dx + dw), 0, MASK),
      y1: clamp(Math.floor(dy + dh), 0, MASK),
    };

    // MediaPipe needs timestamps that always increase
    const timestamp = Math.max(performance.now(), this.lastTimestamp + 1);
    this.lastTimestamp = timestamp;
    if (later) {
      const t = performance.now();
      // Without a callback the masks are copied on the GPU and kept until closed, so this
      // returns without waiting for the model to finish
      const result = segmenter.segmentForVideo(this.roiCanvas, timestamp);
      this.pending = { result, source, steady, measure, startMs: performance.now() - t };
      return;
    }
    segmenter.segmentForVideo(this.roiCanvas, timestamp, (result) => this.readMasks(result, source, steady, measure));
  }
```

### 2.2 CPU-side mask processing (every frame, 256×256)

The steps run in this order inside `readMasks`:

1. **Temporal smoothing.** A change of 0.35 or less is eased with factor `0.3 + 2·|Δ|`. A larger change is followed at once.
2. **Look-ahead.** The shown frame's mask is averaged 50/50 with the next frame's mask wherever the two differ by 0.35 or less.
3. **Quantise** to 8-bit.
4. **`dropStrayBlobs`.** A 4-connected component labelling at level 77/255 (≈0.30). Any component smaller than **15% of the largest** is zeroed.
5. **`protectSkin`.** The face-skin confidence is **eroded** (a min filter of about 3 camera px). Wherever face-skin beats hair, hair is clamped to `255 − faceSkin`.

`src/lib/ar/hair-try-on-engine.ts` lines 1221–1307:

```ts
  private readMasks(result: ImageSegmenterResult, source: Source, steady: boolean, measure: boolean) {
    const masks = result.confidenceMasks;
    const hairMask = masks?.[this.hairIndex];
    if (!masks || !hairMask || hairMask.width !== MASK || hairMask.height !== MASK) return;

    const hair = hairMask.getAsFloat32Array();
    // Each mask read back stalls the GPU for a few milliseconds, so the face and body masks
    // are fetched only on the frames that measure (every other camera frame)
    const face = measure ? masks[this.faceIndex]?.getAsFloat32Array() : undefined;
    const matte = this.matte;
    const bytes = this.maskBytes;
    const blend = steady && this.hasMatte;

    let x0 = MASK;
    let y0 = MASK;
    let x1 = -1;
    let y1 = -1;
    let hairPixels = 0;

    for (let y = 0, i = 0; y < MASK; y++) {
      for (let x = 0; x < MASK; x++, i++) {
        const now = hair[i] > 0 ? Math.min(hair[i], 1) : 0; // also drops NaN
        let value = now;
        if (blend) {
          // Follow a big change at once (something moved, or came in front of the hair) and
          // smooth small ones (the model wavering). The smoothing can be firm because the
          // drawing passes re-fit the mask's edge to each new picture anyway.
          const before = matte[i];
          const change = now - before;
          const size = change < 0 ? -change : change;
          if (size <= 0.35) value = before + change * (0.3 + size * 2);
        }
        matte[i] = value;

        const isHair = now > 0.5;
        if (isHair) hairPixels++;
        if (isHair || (face !== undefined && face[i] > 0.5)) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    this.hasMatte = true;
    this.matteStale = true;

    if (source.kind === "camera" && this.hasPending) {
      // The picture on screen is the previous frame. Its mask is evened out with this
      // newer one wherever the two nearly agree (the model wavering), and kept as it is
      // where they differ a lot (the head moved), so the colour stays on the hair.
      const shown = this.pendingMatte;
      let next = matte;
      if (!sameRoi(this.roi, this.pendingRoi)) {
        recrop(matte, this.lookAhead, MASK, this.roi, this.pendingRoi, 0);
        next = this.lookAhead;
      }
      for (let i = 0; i < MASK_PIXELS; i++) {
        const before = shown[i];
        const change = next[i] - before;
        const value = change <= 0.35 && change >= -0.35 ? before + change * 0.5 : before;
        bytes[i] = (value * 255 + 0.5) | 0;
      }
      this.maskRoi = this.pendingRoi;
    } else {
      for (let i = 0; i < MASK_PIXELS; i++) bytes[i] = (matte[i] * 255 + 0.5) | 0;
      this.maskRoi = this.roi;
    }
    if (source.kind === "camera") {
      this.pendingMatte.set(matte);
      this.pendingRoi = this.roi;
      this.hasPending = true;
    }

    this.dropStrayBlobs(bytes);
    this.protectSkin(bytes, face);

    const pixelsPerMaskPixel = (this.roi.size / MASK) ** 2;
    const hairShare = (hairPixels * pixelsPerMaskPixel) / (source.width * source.height);

    if (measure) {
      const body = masks[this.bodyIndex]?.getAsFloat32Array();
      this.measure(source, face, body, !steady);
      this.report(hairShare > 0.004, steady);
      this.trackHead(source, x0, y0, x1, y1, hairPixels, steady);
    }
  }
```

`src/lib/ar/hair-try-on-engine.ts` lines 1314–1369:

```ts
  private dropStrayBlobs(bytes: Uint8Array) {
    const labels = this.blobLabels.fill(0);
    const stack = this.blobStack;
    const sizes: number[] = [0];
    for (let start = 0; start < MASK_PIXELS; start++) {
      if (labels[start] || bytes[start] < BLOB_LEVEL) continue;
      const label = sizes.length;
      let size = 0;
      let top = 0;
      const visit = (j: number) => {
        if (!labels[j] && bytes[j] >= BLOB_LEVEL) {
          labels[j] = label;
          stack[top++] = j;
        }
      };
      visit(start);
      while (top > 0) {
        const i = stack[--top];
        size++;
        const x = i % MASK;
        // Four neighbours: left, right, up, down
        if (x > 0) visit(i - 1);
        if (x < MASK - 1) visit(i + 1);
        if (i >= MASK) visit(i - MASK);
        if (i < MASK_PIXELS - MASK) visit(i + MASK);
      }
      sizes.push(size);
    }
    if (sizes.length <= 2) return;
    const smallest = Math.max(...sizes) * 0.15;
    for (let i = 0; i < MASK_PIXELS; i++) {
      if (labels[i] && sizes[labels[i]] < smallest) bytes[i] = 0;
    }
  }

  /**
   * Keeps the drawn mask off face skin: wherever the model is surer of face skin (its face
   * mask shrunk by about 3 px) than of hair, the hair mask is held to 1 − that certainty.
   * Hair lying on the forehead, which the model marks as hair, keeps its colour.
   */
  private protectSkin(bytes: Uint8Array, face: Float32Array | undefined) {
    // The face mask arrives every other frame; it is kept, in the crop it was made for
    if (face) {
      const keep = this.faceMask;
      for (let i = 0; i < MASK_PIXELS; i++) keep[i] = (face[i] > 0 ? Math.min(face[i], 1) : 0) * 255;
      const unit = this.roi.size / MASK; // camera pixels per mask pixel
      minFilter(keep, this.faceScratch, Math.max(1, Math.round(3 / unit)));
      this.faceRoi = this.roi;
      this.hasFace = true;
    }
    if (!this.hasFace || !sameRoi(this.faceRoi, this.maskRoi)) return;
    const skin = this.faceMask;
    for (let i = 0; i < MASK_PIXELS; i++) {
      if (skin[i] > bytes[i]) bytes[i] = Math.min(bytes[i], 255 - skin[i]);
    }
  }
```

The erosion helper:

`src/lib/ar/hair-try-on-engine.ts` lines 225–242:

```ts
/** Shrinks a square mask by `radius` pixels (a minimum filter), in place. */
function minFilter(values: Uint8Array, scratch: Uint8Array, radius: number) {
  const pick = Math.min;
  // Rows, then columns
  for (let pass = 0; pass < 2; pass++) {
    const from = pass === 0 ? values : scratch;
    const to = pass === 0 ? scratch : values;
    for (let a = 0; a < MASK; a++) {
      for (let b = 0; b < MASK; b++) {
        let best = from[pass === 0 ? a * MASK + b : b * MASK + a];
        for (let k = Math.max(0, b - radius); k <= Math.min(MASK - 1, b + radius); k++) {
          best = pick(best, from[pass === 0 ? a * MASK + k : k * MASK + a]);
        }
        to[pass === 0 ? a * MASK + b : b * MASK + a] = best;
      }
    }
  }
}
```

The 8-bit mask is uploaded as an `R8` 256×256 texture (texture unit 1, bilinear). It is sampled in frame coordinates through `uRoi`:

`src/lib/ar/hair-shaders.ts` lines 36–45:

```ts
/** The model's mask, read in picture coordinates (it covers only the head crop). */
const MASK_AT = /* glsl */ `
uniform sampler2D uMask;
uniform vec4 uRoi; // xy: crop origin in frame uv, zw: 1 / crop size in frame uv

float maskAt(vec2 uv) {
  vec2 m = (uv - uRoi.xy) * uRoi.zw;
  vec2 inside = step(vec2(0.0), m) * step(m, vec2(1.0));
  return texture(uMask, m).r * inside.x * inside.y;
}`;
```

### 2.3 GPU mask refinement

Two pipelines exist. **Precise** is used when the device can render to half-float targets with 4 draw buffers (`canDrawToHalfFloat`, lines 778–796), which is nearly every device. **Fallback** is used otherwise.

**Precise pipeline: guided filter, then STEADY (with temporal smoothing).**

- **Working size.** The guided filter runs at a longest side of **320 px** (`GUIDE_MAX`). Its output is applied to the frame at up to **1280 px** (`STEADY_MAX`).
- **Guide.** The frame's RGB, centred on 0.5.
- **Window.** Built from mipmaps. The radius is `guidedRadius = 10` camera px, converted to a mip LOD `log2(radius × 320/srcWidth)` and clamped to 0–4. **ε = 0.001**.
- **Coefficients.** Sampled at LOD 1, then applied per full-resolution pixel. The result is clamped:
  - at most `smoothstep(0.02, 0.2, model mask at LOD 2)` (no hair far from the model's hair);
  - at least `smoothstep(0.8, 0.95, model mask at LOD 0)` (sure hair stays hair).
- **Temporal steadying.** 72% of the previous frame's coverage is kept wherever the frame did not move (`STEADY_HOLD = 0.72`). A coverage drop of more than 0.2 is taken at once. Photos use a hold of 0.

`src/lib/ar/hair-try-on-engine.ts` lines 1931–1937:

```ts
      // A window reaching the tuning's radius (in camera pixels) each way; mipmap level k
      // averages about 2^k working pixels each way. uEpsilon is how much colour difference
      // it takes before the mask starts following the picture.
      const radius = (this.tuning.guidedRadius * width) / source.width;
      gl.uniform1f(uniforms.uWindowLod, clamp(Math.log2(Math.max(radius, 1)), 0, 4));
      gl.uniform1f(uniforms.uEpsilon, 0.001);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
```

`src/lib/ar/hair-shaders.ts` lines 88–150:

```ts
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
```

`src/lib/ar/hair-shaders.ts` lines 270–315:

```ts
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
  matte = max(matte, smoothstep(0.8, 0.95, textureLod(uMomentA, vUv, 0.0).a));
  vec2 decided = hairCover(matte, textureLod(uMomentA, vUv, 1.0).a, source, vUv);
  float cover = decided.x;
  float y = dot(source, LUMA);

  // Has the picture changed here since the last frame? Compared slightly blurred, so
  // camera grain doesn't count as movement
  vec3 change = textureLod(uFrame, vUv, 1.5).rgb - textureLod(uPrevFrame, vUv, 1.5).rgb;
  float moved = smoothstep(0.015, 0.05, abs(dot(change, LUMA)));
  float keep = uHold * (1.0 - moved);

  vec4 before = texture(uPrevSteady, vUv);
  // Colour builds up steadily but leaves at once, e.g. when a hand comes across
  float keepCover = cover < before.r - 0.2 ? 0.0 : keep;
  outSteady = vec4(mix(cover, before.r, keepCover), mix(y, before.g, keep), mix(decided.y, before.b, keep), 1.0);
}`;
```

**Fallback pipeline.** A 13-tap cross-bilateral blur of the mask at up to 768 px, with colour falloff 60. There is no GPU temporal smoothing.

`src/lib/ar/hair-shaders.ts` lines 47–86:

```ts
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
```

**Both pipelines: hair and background colour fields.** At up to 192 px, the shader writes:

- "certainly hair", where the mask passes `smoothstep(0.8, 0.95)`;
- "certainly background", where the mask is below `1 − smoothstep(0.03, 0.12)`.

Each is a premultiplied colour texture, and its mipmaps are the blur. Later passes divide colour by coverage to get "average hair colour near here" and "average background colour near here".

`src/lib/ar/hair-shaders.ts` lines 152–176:

```ts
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
```

### 2.4 Threshold, coverage decision and feathering

- **Base coverage.** `smoothstep(uThreshold − 0.17, uThreshold + 0.25, matte)` = `smoothstep(0.13, 0.55, matte)`.
- **Stricter coverage.** Pixels brighter than the wearer's brightest hair, or much darker than their darkest, get `smoothstep(0.45, 0.9, matte)` instead.
- **Other adjustments in `HAIR_COVER`.** A background-colour rejection, a "mixed pixel" estimate (`mixedIn`) and a skin-colour veto. The full code is in section 7.
- **Feather, in the composite pass (dye shades only).** An 8-tap ring at `uFeather = 8` frame px gives `fade = smoothstep(0.1, 0.8, meanCoverAround) × (1 − pullBack × skinTrust × skinNearby)`. `pullBack` is **0.75** for No.1–6 and **0.25** for No.7–9.
- **No.7–9 only.** After the feather, `cover = smoothstep(0.05, 0.55, cover)`. This makes the edge **harder**, not softer.

`src/lib/ar/tuning.ts` lines 22–29:

```ts
export const DEFAULT_TUNING: TryOnTuning = {
  lift: 0.2,
  strength: 0.75,
  chromaFloor: 0.35,
  maskThreshold: 0.3,
  guidedRadius: 10,
  feather: 8,
};
```

---

## 3. Shade config

### 3.1 Catalogue (`src/data/shades.ts`, `OFFICIAL_SHADES`, lines 130–300)

Only the fields the try-on reads are listed. Price, rating, description and video are left out. With Shopify connected, the catalogue is rebuilt from Shopify (`src/lib/shopify/catalog.ts`). Ids stay `shade-N`, but `hex` and `swatchThumb` can be overridden by Shopify (line 339). The try-on's per-shade tables are keyed by id, so they still apply.

| id | code / name | `hex` (catalogue) | `swatchImage` | try-on swatch (`CLEAN_SWATCH_CIRCLES`) | `modelImage` |
|---|---|---|---|---|---|
| shade-0-0 | No.0/0 Clear | `#F2EFF0` | `/images/products/swatches/shade_1_swatch.png` | `/images/products/swatches/clean/circle_shade_1.png` | `/images/results/model_shade_1.jpg` |
| shade-1 | No.1 Black | `#2D2C2D` | `…/shade_2_swatch.png` | `…/clean/circle_shade_2.png` | `/images/results/model_shade_2.jpg` |
| shade-3 | No.3 Brown | `#241E1C` | `…/shade_3_swatch.png` | `…/clean/circle_shade_3.png` | `/images/results/model_shade_3_v2.jpg` |
| shade-4 | No.4 Medium Brown | `#4E4136` | `…/shade_4_swatch.png` | `…/clean/circle_shade_4.png` | `/images/results/model_shade_4_v2.jpg` |
| shade-5 | No.5 Light Brown | `#624F44` | `…/shade_5_swatch.png` | `…/clean/circle_shade_5.png` | `/images/results/model_shade_5.jpg` |
| shade-6 | No.6 Dark Blonde | `#755A42` | `…/shade_6_swatch.png` | `…/clean/circle_shade_6.png` | `/images/results/model_shade_6_v2.jpg` |
| shade-7 | No.7 Medium Blonde | `#BE966C` | `…/shade_7_swatch.png` | `…/clean/circle_shade_7.png` | `/images/results/model_shade_7.jpg` |
| shade-8 | No.8 Light Blonde | `#D2A982` | `…/shade_8_swatch.png` | `…/clean/circle_shade_8.png` | `/images/results/model_shade_8_v2.jpg` |
| shade-9 | No.9 Very Light Blonde | `#E3C8AD` | `…/shade_9_swatch.png` | `…/clean/circle_shade_9.png` | `/images/results/model_shade_9.jpg` |

No.0/0 Clear is hidden from the try-on. No.7–9 are shown:

`src/components/ar/hair-try-on.tsx` lines 18–30:

```tsx
// Shades left out of the try-on. All shades are shown for now while they're being tested;
// uncomment an id to hide that shade from the try-on again.
const HIDDEN_TRY_ON_SHADES: string[] = [
  "shade-0-0", // No.0/0 Clear (remove this line to show it again)
  // "shade-7", // No.7 Medium Blonde
  // "shade-8", // No.8 Light Blonde
  // "shade-9", // No.9 Very Light Blonde
];

/** Whether a shade can be shown in the try-on. */
export function canTryOnShade(shadeId: string) {
  return !HIDDEN_TRY_ON_SHADES.includes(shadeId);
}
```

### 3.2 Render parameters (`src/lib/ar/shade-profiles.ts`)

These are the objects the renderer actually uses: profile type, lift-shade list, swatch OKLab, worn tones.

`src/lib/ar/shade-profiles.ts` lines 19–117:

```ts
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
   * No.7, No.8, No.9 only: drawn by liftToShade in hair-shaders.ts, which lifts the hair onto
   * `liftRgb` (the swatch colour, sRGB 0–1) in linear light instead of the dye blend.
   */
  lift?: boolean;
  liftRgb?: Rgb;
}

/** The shades drawn by liftToShade, and their swatch colours */
const LIFT_SHADES: Record<string, string> = {
  "shade-7": "#BE966C",
  "shade-8": "#D2A982",
  "shade-9": "#E3C9AD",
};

/** Swatch lightness (OKLab L) from which a shade counts as light: No.7 is 0.68, No.6 0.47 */
const LIGHT_SWATCH_L = 0.6;

/** The `lighten` setting for a dye shade with this swatch colour */
const lightenFor = (swatch: OkLch) => (swatch.L >= LIGHT_SWATCH_L ? 0.6 : undefined);

/**
 * Each shade's swatch photo (public/images/products/swatches/clean) measured in OKLab:
 * the mean lightness, mean chroma and mean hue over the middle of the swatch. This is the
 * colour the dye blend moves the hair toward.
 */
const deg = (d: number) => (d * Math.PI) / 180;
const SWATCH_OKLAB: Record<string, OkLch> = {
  "shade-1": { L: 0.264, C: 0.0025, h: deg(-43.9) },
  "shade-3": { L: 0.228, C: 0.0109, h: deg(44.6) },
  "shade-4": { L: 0.361, C: 0.0256, h: deg(60.8) },
  "shade-5": { L: 0.423, C: 0.0324, h: deg(53.8) },
  "shade-6": { L: 0.474, C: 0.05, h: deg(63.5) },
  "shade-7": { L: 0.682, C: 0.0753, h: deg(66.8) },
  "shade-8": { L: 0.746, C: 0.0732, h: deg(63.8) },
  "shade-9": { L: 0.836, C: 0.0501, h: deg(67.5) },
};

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
 * Tones of each shade as worn, shadow → highlight. Measured by running the
 * try-on's own hair segmentation over the on-model photo of each shade and
 * averaging the hair pixels around each of STOP_QUANTILES.
 */
const WORN_TONES: Record<string, string[]> = {
  "shade-1": ["#020404", "#060809", "#0A0C0D", "#111312", "#1C1C1B", "#292927", "#42403D"],
  "shade-3": ["#0A0301", "#110905", "#160F09", "#1D1610", "#271F19", "#342C25", "#4D443C"],
  "shade-4": ["#0A0603", "#160E09", "#1F150D", "#281D14", "#34281E", "#42352A", "#5E5044"],
  "shade-5": ["#0E0703", "#201209", "#2D1B0E", "#3A2615", "#493220", "#59412E", "#785F4C"],
  "shade-6": ["#150A03", "#2B1909", "#392410", "#483019", "#593E26", "#6A4E35", "#896C52"],
  "shade-7": ["#1E1106", "#412811", "#57391D", "#6B4A2B", "#7F5C3C", "#93704E", "#B6936F"],
  "shade-8": ["#301F12", "#573A23", "#6C4B30", "#7E5C3F", "#926F50", "#A48263", "#C4A384"],
  "shade-9": ["#4D3728", "#795D49", "#8A6E59", "#9C806B", "#AC927D", "#BCA491", "#D5C2B2"],
};

/**
 * Brightness of the brightest surfaces in the photos WORN_TONES was measured
 * from. The engine compares the wearer's scene against this to light the shade
 * the way their own scene is lit.
 */
export const WORN_TONES_SCENE_WHITE = 0.72;
```

How a profile is built:

`src/lib/ar/shade-profiles.ts` lines 254–278:

```ts
export function getHairShadeProfile(shade: ProfiledShade): HairShadeProfile {
  if (shade.id === "shade-0-0" || shade.colorFamily === "clear" || /\bclear\b/i.test(shade.name)) {
    return GLOSS_PROFILE;
  }

  const cached = profileCache.get(cacheKey(shade));
  if (cached) return cached;

  const measured = WORN_TONES[shade.id];
  const stops = measured ? measured.map((hex) => hexToRgb(hex)!) : tonesFromHex(shade.hex);

  // Clear's silver replaces the hair's tones; every dye shade keeps the wearer's own
  const natural = shade.id !== "shade-0-0";
  const swatch = SWATCH_OKLAB[shade.id] ?? oklchOf(hexToRgb(shade.hex) ?? stops[MID_STOP]);
  const profile: HairShadeProfile = natural
    ? { kind: "colour", stops, natural, swatch, lighten: lightenFor(swatch) }
    : { kind: "colour", stops };
  const liftHex = LIFT_SHADES[shade.id];
  if (liftHex && profile.natural) {
    profile.lift = true;
    profile.liftRgb = hexToRgb(liftHex)!;
  }
  profileCache.set(cacheKey(shade), profile);
  return profile;
}
```

Resulting per-shade parameters. The global tuning applies to all shades: `lift 0.2`, `strength 0.75`, `chromaFloor 0.35`, `maskThreshold 0.3`, `guidedRadius 10`, `feather 8`.

| Shade | Render path | Target colour | `lighten` | `uMix` applied | Edge pull-back near skin | Edge hardening |
|---|---|---|---|---|---|---|
| No.1, 3, 4, 5, 6 | `natural()` (OKLab) | `SWATCH_OKLAB` (measured from the clean swatch photo) | unset (0) | 0.75 | 0.75 | no |
| No.7 | `liftToShade()` (linear) | `#BE966C` | 0.6, **unused** on this path | **no (100%)** | 0.25 | `smoothstep(0.05, 0.55)` |
| No.8 | `liftToShade()` | `#D2A982` | 0.6, unused | no (100%) | 0.25 | yes |
| No.9 | `liftToShade()` | `#E3C9AD` (catalogue has `#E3C8AD`) | 0.6, unused | no (100%) | 0.25 | yes |
| No.0/0 Clear | gloss LUT | n/a | n/a | n/a | n/a | n/a |

There are no per-shade opacity, blend-mode, brightness or saturation fields beyond these.

---

## 4. Recolour pipeline

### 4.1 Steps per frame

1. **Upload.** The camera frame or photo is uploaded as an `RGBA8` texture with mipmaps. It is **not** an sRGB texture format, so the shader reads gamma-encoded values. `natural()` converts with the exact sRGB curve; `liftToShade()` converts with `pow(x, 2.2)`.
2. **Mask pipeline** (section 2). It produces, per pixel: `cover` (how much to recolour), `mixedIn` (the hair share of a hair/background mixed pixel) and `yTone` (steadied brightness, used only by the LUT path).
3. **Composite pass** (`COMPOSITE_FRAGMENT`):
   1. **Feather.** The 8-tap ring with skin pull-back. No.7–9 then harden the edge with `smoothstep(0.05, 0.55)`.
   2. **`rest`.** The part of the pixel not recoloured outright has its hair share swapped from the local average old hair colour to that colour recoloured.
   3. **`colour`, per path:**
      - No.1–6: `natural(source)`.
      - No.7–9: `liftToShade(lit)`, where `lit` blends the pixel with the blurred local hair average whenever `coverRaw < 0.95`.
      - Clear: the gloss LUT.
   4. **Soft clip.** Out-of-range colour is eased toward white.
   5. **Output** `= mix(rest, colour, cover × uStrength)`. This is a normal/alpha blend. `uStrength` fades from 0 to 1 at ×0.16 per frame when the source or shade kind changes (engine line 2076).

### 4.2 Colour spaces and blend modes

**`natural()`, used by No.1–6.** Works in **OKLab / OKLCh**.

- **Lightness:** `L1 = L0 + (mean1 − meanL)`, where `mean1 = mix(meanL, swatchL, 0.2)`. This is an additive shift with a contrast factor of 1. When `lighten > 0` (No.7+ at `c47d667` only), it is mixed toward a multiplicative `L0 × mean1 / meanL`.
- **Hue:** set to the swatch's, one hue for the whole head.
- **Chroma:** `swatchC × clamp(L1 / swatchL, 0.35, 1)`.
- **Opacity:** the result is mixed over the source at `uMix = 0.75`.
- **Blend equivalent:** roughly a "Color"-style replacement of hue and chroma plus a small luminance shift, at 75% opacity.
- **Texture:** preserved two ways. Each pixel's own L offset is kept exactly, and 25% of the original pixel always remains.
- **Highlights:** nothing explicit. Chroma is capped at the swatch's, so highlights do not oversaturate.

**`liftToShade()`, used by No.7–9 (uncommitted).** Works in **linear RGB** (gamma 2.2), with luminance weights Rec.709 `0.2126/0.7152/0.0722`.

- **Relative luminance:** `rel = clamp(L / hairMeanLin, 0.03, 3.5)`.
- **New luminance:** `newL = min(tL × rel^0.8 / relGain, 0.95)`. Dividing by `relGain` makes the hair's average land on the swatch's luminance `tL`.
- **Colour:** `col = shadeLinear × newL / tL`. Every pixel gets the swatch's exact chromaticity, scaled in brightness.
- **Shine:** where `rel > 1.6` (full at 3.0), up to 35% of `1.25 × mix(swatch, grey, 0.35)` is added.
- **Opacity:** 100%, because `uMix` is not applied.
- **Blend equivalent:** a luminance-ratio replacement, close to "multiply the swatch by the pixel's relative brightness".
- **Texture:** what survives is luminance ratios at power 0.8. There is no chroma variation, and pixels darker than 3% of the mean are all clamped to one value.

**Clear (gloss).** `source × (1 + lift / y)`, where `lift` comes from the LUT alpha.

**The tone LUT (`src/lib/ar/tone-curve.ts`).** This 256-entry table is built from the measured `WORN_TONES`, the wearer's hair quantiles, the scene exposure and the light tint. It has curve slope limits, highlight roll-off and shine fade. Its RGB output is used only in the `else` branch (`uNatural == 0`), which **no current dye shade reaches**: every dye profile is `natural: true` and has a `swatch`. The same goes for `yTone`, the grey-zone gain `zone`, `uEdgeCap` and `uDenoise`: they only feed LUT lookups.

### 4.3 Full shader code

Vertex shader:

`src/lib/ar/hair-shaders.ts` lines 27–34:

```ts
export const VERTEX = /* glsl */ `#version 300 es
in vec2 aPosition;
uniform float uFlipY;
out vec2 vUv;
void main() {
  vUv = vec2(aPosition.x * 0.5 + 0.5, uFlipY > 0.5 ? 0.5 - aPosition.y * 0.5 : 0.5 + aPosition.y * 0.5);
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;
```

Composite fragment shader, complete. It includes `natural()`, `liftToShade()` and `main()`. `${HAIR_COVER}` expands to the code in section 7.

`src/lib/ar/hair-shaders.ts` lines 317–569:

```ts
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
  if (uPrecise == 1) {
    vec3 steady = texture(uSteady, uv).rgb;
    cover = steady.r;
    yTone = steady.g;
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
    // Soft outer edge: colour fades out over uFeather pixels toward the edge of the hair,
    // so flyaways blend in, and pulls back further where skin is right next to it
    // (forehead, temples, ears)
    float around = 0.0;
    float skin = 0.0;
    for (int i = 0; i < 8; i++) {
      float angle = float(i) * 0.785398;
      vec2 at = uv + vec2(cos(angle), sin(angle)) * uFeather * uTexel;
      around += coverAt(at);
      if (uSkin.a > 0.0) skin = max(skin, skinLikeAt(at));
    }
    // (No.7–9 pull back less near skin: a light shade leaves any hair tip it misses at the
    // fringe and temples visibly dark. The skin test in HAIR_COVER still keeps it off skin)
    float pullBack = uLiftShade == 1 ? 0.25 : 0.75;
    float fade = smoothstep(0.1, 0.8, around / 8.0) * (1.0 - pullBack * uSkin.a * skin);
    cover *= fade;
    mixedIn *= fade;
  }

  // No.7–9: a pixel the mask counts as partly hair takes the shade more fully, as most of it is
  // hair. Blending a light shade half-and-half with the dark hair beneath leaves a dark rim round
  // the hair and dark tips; a dark shade hides that, so No.1–6 keep the plain soft edge
  float coverRaw = cover;
  if (uLiftShade == 1) cover = smoothstep(0.05, 0.55, cover);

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
      vec3 hairNew = uNatural == 1 ? (uLiftShade == 1 ? liftToShade(hairOld, uShadeRgb, uHairMeanLin) : natural(hairOld)) : toneHair.rgb;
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
  if (uNatural == 1) {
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
```

The uniforms for the dye paths:

`src/lib/ar/hair-try-on-engine.ts` lines 2191–2213:

```ts
  /** The inputs of the dye blend (see `natural` in hair-shaders.ts); Clear doesn't use it. */
  private setNaturalUniforms(gl: WebGL2RenderingContext, uniforms: Program["uniforms"], source: Source) {
    const profile = this.profile;
    const swatch = profile?.kind === "colour" && profile.natural === true ? profile.swatch : undefined;
    gl.uniform1i(uniforms.uNatural, swatch ? 1 : 0);
    if (!swatch) return;
    const tuning = this.tuning;

    gl.uniform1f(uniforms.uHairMeanL, this.hairMeanL);
    gl.uniform3f(uniforms.uTargetLCh, swatch.L, swatch.C, swatch.h);
    gl.uniform1f(uniforms.uLift, tuning.lift);
    gl.uniform1f(uniforms.uChromaFloor, tuning.chromaFloor);
    gl.uniform1f(uniforms.uLighten, profile?.kind === "colour" ? (profile.lighten ?? 0) : 0);
    gl.uniform1f(uniforms.uMix, tuning.strength);
    // No.7–9: liftToShade instead of the dye blend
    const lift = profile?.kind === "colour" && profile.lift === true && profile.liftRgb ? profile.liftRgb : undefined;
    gl.uniform1i(uniforms.uLiftShade, lift ? 1 : 0);
    if (lift) gl.uniform3f(uniforms.uShadeRgb, lift[0], lift[1], lift[2]);
    gl.uniform1f(uniforms.uHairMeanLin, this.hairMeanLin);
    gl.uniform1f(uniforms.uRelGain, this.relGain);
    gl.uniform1f(uniforms.uFeather, tuning.feather);
    gl.uniform2f(uniforms.uTexel, 1 / source.width, 1 / source.height);
  }
```

---

## 5. Light vs dark logic

### 5.1 Where lighter shades are treated differently

There are two switches, and both are set in `shade-profiles.ts`:

1. **`lighten`**: `swatch.L >= 0.6` gives 0.6. This is true for No.7 (0.682), No.8 (0.746) and No.9 (0.836), and false for No.6 (0.474). It is only read inside `natural()`, which No.7–9 **no longer reach** in the working tree. So it has no effect there.
2. **`lift` / `liftRgb`**: a hard-coded id list, `LIFT_SHADES = { shade-7, shade-8, shade-9 }`. It sets `uLiftShade = 1`, and that changes five things in the composite shader:

| # | What changes for No.7–9 | Code |
|---|---|---|
| a | Colour comes from `liftToShade()` instead of `natural()` | `hair-shaders.ts:542-553` |
| b | **No `uMix`**: 100% replacement instead of 75% | `natural()` ends `mix(source, recoloured, uMix)`; `liftToShade()` has no equivalent |
| c | Brightness for any pixel with `coverRaw < 0.95` is taken partly or fully from the **blurred local hair average** (`nearby()`, mip LOD 1.5 / 3 / 4.5 of a 192 px texture), not from the pixel itself | `hair-shaders.ts:547-550` |
| d | Edge hardening: `cover = smoothstep(0.05, 0.55, cover)` | `hair-shaders.ts:506-507` |
| e | Feather pull-back near skin is 0.25 instead of 0.75 | `hair-shaders.ts:497` |
| f | The mixed-pixel swap uses `liftToShade` too | `hair-shaders.ts:527` |

The engine side measures two values used only by this path, `hairMeanLin` and `relGain` (`updateHairMeanLin`, engine lines 2136–2189).

### 5.2 Why No.6 and No.7 look different (working tree)

| | No.6 Dark Blonde | No.7 Medium Blonde |
|---|---|---|
| Path | `natural()`, OKLab | `liftToShade()`, linear RGB |
| Where the hair's mean ends up | 20% of the way from the wearer's mean L to swatch L 0.474. For hair at L 0.30 that is **0.335 (+0.035)** | **The full luminance of `#BE966C`**: linear Y 0.345, OKLab L **0.70** |
| Per-pixel lightness | own offset kept (contrast ×1) | ratio kept at power **0.8**; floor at 3% of the mean |
| Hue / chroma | swatch hue, chroma scaled with L (shadows less saturated) | swatch chromaticity, **identical** on every pixel |
| Original pixel left in | **25%** | **0%** |
| Edge | soft `smoothstep(0.13, 0.55)` × feather | the same, then hardened with `smoothstep(0.05, 0.55)` |
| Edge pixels (`coverRaw < 0.95`) | own brightness | brightness from the blurred hair average |
| Target colour source | measured swatch photo (`SWATCH_OKLAB`) | catalogue hex (`LIFT_SHADES`) |

How bright each lift-shade target is, compared with the brand's own measured on-model median for the same shade (`WORN_TONES[...][3]`). Computed from the hex values with the same 2.2 gamma `liftToShade` uses:

| Shade | `liftRgb` | OKLab L / C / h | linear Y | Worn median | Worn OKLab L / C / h | Worn linear Y | Target ÷ worn |
|---|---|---|---|---|---|---|---|
| No.7 | `#BE966C` | 0.700 / 0.075 / 67.5° | 0.345 | `#6B4A2B` | 0.438 / 0.064 / 63.1° | 0.080 | **4.3×** |
| No.8 | `#D2A982` | 0.762 / 0.071 / 65.0° | 0.444 | `#7E5C3F` | 0.503 / 0.062 / 61.2° | 0.124 | **3.6×** |
| No.9 | `#E3C9AD` | 0.851 / 0.048 / 69.2° | 0.619 | `#9C806B` | 0.621 / 0.046 / 58.6° | 0.240 | **2.6×** |

### 5.3 At commit `c47d667` (without the uncommitted edits)

`uLiftShade` does not exist at that commit, so No.7–9 use `natural()` like the darker shades. The only difference is `uLighten = 0.6`: lightness becomes 60% multiplicative and 40% additive. Everything else is shared: 20% lift, 75% mix, the same edge. For hair at OKLab L 0.30, the No.7 mean would move by about +0.076, against +0.035 for No.6. So on that build No.7–9 would come out **only modestly lighter than No.6**, not as a flat filter. The flat/peach/helmet symptoms match the working-tree path above.

---

## 6. Original hair analysis

**Yes.** `measure()` runs every other camera frame, or once per photo. It reads the 256×256 crop and the smoothed mask and measures five things:

| Measured | How | Used by |
|---|---|---|
| `hairMeanL`: mean **OKLab L** of the hair | mask-weighted over pixels with mask > 0.3; eased 20% per measurement | `natural()` (No.1–6): the mean that is shifted |
| `hairMeanLin` and `relGain` | the crop is averaged into a 32×32 grid of 8×8 cells. Cells with mean mask > 0.63 count. Each cell's average **sRGB** colour is then linearised (gamma 2.2), and the cells are averaged. `relGain` = the mean of `clamp(L/mean, 0.03, 3.5)^0.8` over pixels with mask > 0.63. Runs every 3rd measurement (about every 6th frame), eased 20%. Starts at 0.03 and 1 until measured. | `liftToShade()` (No.7–9) |
| `hairTones`: 7 luma quantiles (3/15/30/50/70/85/97%) after the grey-zone tone-down, and `hairRange` (3% and 97%) | histogram over pixels with mask > 0.7 | `hairRange` feeds the coverage test (too bright / too dark); `hairTones` feeds the LUT (unused by dye shades) and `uEdgeCap` |
| Grey-regrowth zones (32×32 grid) | zones brighter and less colourful than the 30th-percentile "pigmented" tone get a gain below 1 | the LUT path only (`yTone × zone`), so not dye shades |
| Skin colour, `skinLookalike`, and the depth level estimate | face-skin pixels (> 0.8); the share of hair that is skin-coloured; `levelFromHairTone(p30 / exposure)` | skin veto trust (`uSkin.a`); level is reported to the UI through `onInfo` |

`src/lib/ar/hair-try-on-engine.ts` lines 1372–1507:

```ts
  private measure(source: Source, face: Float32Array | undefined, body: Float32Array | undefined, instant: boolean) {
    const { x0, y0, x1, y1 } = this.filled;
    if (x1 - x0 < 8 || y1 - y0 < 8) return;

    const pixels = this.roiCtx.getImageData(0, 0, MASK, MASK).data;
    const matte = this.matte;
    this.updateHairMeanLin(pixels, instant);
    const hairHist = this.hairHist.fill(0);
    const zoneLuma = this.zoneLuma.fill(0);
    const zoneChroma = this.zoneChroma.fill(0);
    const zoneWeight = this.zoneWeight.fill(0);
    let hairWeight = 0;

    // Skin tone, and how much of the hair could pass for it. Judged the way the shader does:
    // by colouring (colour divided by brightness), with brightness allowed to differ.
    const skinWas = this.skin;
    const skinWasLevel = Math.max(skinWas[0] * 0.299 + skinWas[1] * 0.587 + skinWas[2] * 0.114, 0.02) * 255;
    let skinR = 0;
    let skinG = 0;
    let skinB = 0;
    let skinCount = 0;
    let hairCount = 0;
    let lookalikes = 0;

    // Every second pixel each way is plenty for stable statistics
    for (let y = y0; y < y1; y += 2) {
      for (let x = x0; x < x1; x += 2) {
        const i = y * MASK + x;
        const r = pixels[i * 4];
        const g = pixels[i * 4 + 1];
        const b = pixels[i * 4 + 2];
        const level = (r * 77 + g * 150 + b * 29) >> 8;

        const m = matte[i];
        if (m > 0.7) {
          hairHist[level] += m;
          hairWeight += m;
          const zone = (y >> ZONE_SHIFT) * ZONES + (x >> ZONE_SHIFT);
          zoneLuma[zone] += m * level;
          zoneChroma[zone] += (m * (Math.max(r, g, b) - Math.min(r, g, b))) / (level + 12);
          zoneWeight[zone] += m;

          if (this.hasSkin && m > 0.9) {
            hairCount++;
            const brightness = level / skinWasLevel;
            if (brightness > 0.71 && brightness < 1.9) {
              const own = Math.max(level, 5);
              const dr = r / own - (skinWas[0] * 255) / skinWasLevel;
              const dg = g / own - (skinWas[1] * 255) / skinWasLevel;
              const db = b / own - (skinWas[2] * 255) / skinWasLevel;
              if (dr * dr + dg * dg + db * db < 0.03) lookalikes++;
            }
          }
        } else if (face !== undefined && face[i] > 0.8) {
          skinR += r;
          skinG += g;
          skinB += b;
          skinCount++;
        }
      }
    }

    const ease = instant ? 1 : 0.1;
    let pigmentedTone = 0;

    if (hairWeight > 24) {
      // The 30th percentile stands for the wearer's pigmented hair: unlike the median, it
      // stays put even when a third or more of the hair has gone grey
      const raw = [0, 0, 0];
      quantiles(hairHist, hairWeight, [0.03, 0.3, 0.97], raw);
      const settle = this.hasHairTones ? ease : 1;
      this.hairRange[0] += (raw[0] - this.hairRange[0]) * settle;
      this.hairRange[1] += (raw[2] - this.hairRange[1]) * settle;
      pigmentedTone = raw[1];
      // Cameras often crush black hair to pure black; measured against that, any hair
      // catching a little light would look many times brighter and be taken for grey
      this.findGreyZones(Math.max(raw[1] * 255, 14), instant);

      // The hair's brightness once grey zones are toned down: this is what the shade is laid over
      const zoneGain = this.zoneGain;
      hairHist.fill(0);
      // Also the hair's mean OKLab lightness, weighted by the mask: the dye blend moves it
      // toward the swatch's and keeps every pixel's distance from it
      let sumL = 0;
      let sumWeight = 0;
      for (let y = y0; y < y1; y += 2) {
        for (let x = x0; x < x1; x += 2) {
          const i = y * MASK + x;
          const m = matte[i];
          if (m <= 0.3) continue;
          const r = pixels[i * 4];
          const g = pixels[i * 4 + 1];
          const b = pixels[i * 4 + 2];
          sumL += m * oklabLightness(r, g, b);
          sumWeight += m;
          if (m <= 0.7) continue;
          const level = (r * 77 + g * 150 + b * 29) >> 8;
          hairHist[(level * zoneGain[(y >> ZONE_SHIFT) * ZONES + (x >> ZONE_SHIFT)] + 0.5) | 0] += m;
        }
      }
      if (sumWeight > 0) {
        // Smoothed over frames (each new measurement counts 20%), so the hair doesn't pulse
        const mean = sumL / sumWeight;
        this.hairMeanL = this.hasHairMean && !instant ? this.hairMeanL * 0.8 + mean * 0.2 : mean;
        this.hasHairMean = true;
      }
      quantiles(hairHist, hairWeight, STOP_QUANTILES, this.measured);
      for (let i = 0; i < this.hairTones.length; i++) {
        this.hairTones[i] += (this.measured[i] - this.hairTones[i]) * settle;
      }
      this.hasHairTones = true;
      this.lutStale = true;
    }

    if (skinCount > 30) {
      const settle = this.hasSkin ? ease : 1;
      const now = [skinR / skinCount / 255, skinG / skinCount / 255, skinB / skinCount / 255];
      for (let c = 0; c < 3; c++) this.skin[c] += (now[c] - this.skin[c]) * settle;
      this.hasSkin = true;
    }
    if (hairCount > 60) {
      // Eased slowly: a hand resting on the hair for a moment mustn't talk the engine out of
      // telling skin from hair
      this.skinLookalike += (lookalikes / hairCount - this.skinLookalike) * (instant ? 1 : 0.04);
    }

    if (instant || --this.sceneCountdown <= 0) {
      this.sceneCountdown = SCENE_EVERY;
      this.measureScene(source, face, body, instant);
    }

    if (pigmentedTone > 0) {
      const level = levelFromHairTone(pigmentedTone / this.exposure);
      this.hairLevel = this.hairLevel === null ? level : this.hairLevel + (level - this.hairLevel) * ease;
    }
  }
```

`src/lib/ar/hair-try-on-engine.ts` lines 2130–2189:

```ts
  /**
   * hairMeanLin for liftToShade. The picture and the mask (this.matte, only read) are averaged
   * into a 32x32 grid; cells where the mask averages over 0.63 count. measure() runs on every
   * other camera frame, so taking every 3rd call means every 6th frame. A photo (instant) has
   * no frames to smooth over, so its value is taken as measured.
   */
  private updateHairMeanLin(pixels: Uint8ClampedArray, instant: boolean) {
    if (!instant && this.hairMeanLinCalls++ % 3 !== 0) return;
    const CELLS = 32;
    const STEP = MASK / CELLS;
    const lin = HAIR_LINEAR;
    let sum = 0;
    let count = 0;
    for (let cy = 0; cy < CELLS; cy++) {
      for (let cx = 0; cx < CELLS; cx++) {
        let mask = 0;
        let r = 0;
        let g = 0;
        let b = 0;
        for (let y = cy * STEP; y < (cy + 1) * STEP; y++) {
          for (let x = cx * STEP; x < (cx + 1) * STEP; x++) {
            const i = y * MASK + x;
            mask += this.matte[i];
            r += pixels[i * 4];
            g += pixels[i * 4 + 1];
            b += pixels[i * 4 + 2];
          }
        }
        const n = STEP * STEP;
        if (mask / n <= 0.63) continue;
        // The cell's average colour, then linear luminance as liftToShade computes it
        sum += 0.2126 * lin[Math.round(r / n)] + 0.7152 * lin[Math.round(g / n)] + 0.0722 * lin[Math.round(b / n)];
        count++;
      }
    }
    if (count > 0) {
      const now = sum / count;
      this.hairMeanLin = instant ? now : this.hairMeanLin * 0.8 + now * 0.2;
      // The average of pow(rel, 0.8) over the hair's pixels, which liftToShade divides by so
      // the hair's average lands on the swatch
      const mean = Math.max(this.hairMeanLin, 0.01);
      let relSum = 0;
      let relCount = 0;
      for (let i = 0; i < MASK_PIXELS; i += 2) {
        if (this.matte[i] <= 0.63) continue;
        const L = 0.2126 * lin[pixels[i * 4]] + 0.7152 * lin[pixels[i * 4 + 1]] + 0.0722 * lin[pixels[i * 4 + 2]];
        relSum += Math.pow(Math.min(Math.max(L / mean, 0.03), 3.5), 0.8);
        relCount++;
      }
      if (relCount > 0) {
        const gain = relSum / relCount;
        this.relGain = instant ? gain : this.relGain * 0.8 + gain * 0.2;
      }
    }
    const t = performance.now();
    if (t - this.hairMeanLinLogged >= 1000) {
      this.hairMeanLinLogged = t;
      console.info(`[try-on] hairMeanL ${this.hairMeanLin.toFixed(4)} relGain ${this.relGain.toFixed(3)} (${count} hair cells of 32x32)`);
    }
  }
```

One detail in `updateHairMeanLin`: it linearises the **average sRGB value of each 8×8 cell**, not each pixel. For textured hair, that comes out lower than the true mean linear luminance. `relGain` is computed per pixel against that same mean, which compensates for the average, but the estimate is still coarse. The function also logs to the console once a second (`[try-on] hairMeanL …`).

---

## 7. Edge and face handling

| Concern | What the code does | Where |
|---|---|---|
| **Face / skin excluded** | (1) The model's `face-skin` confidence, eroded about 3 px, caps the hair mask wherever skin is surer than hair (CPU). (2) A colour veto in `HAIR_COVER`: a pixel with the wearer's skin colouring and 0.62–2.1× skin brightness, unlike nearby hair, has its coverage cut. It is turned off for people whose hair is itself skin-coloured (`uSkin.a` from `skinLookalike`). (3) The feather pulls back near skin-coloured pixels. `body-skin` (neck, hands) is used only to exclude surfaces from the scene-light reading, not to protect the mask. | engine `1354-1369`, `1828-1837`; shader `257-265`, `483-501` |
| **Mask edge** | The guided filter snaps the soft edge to colour edges. Coverage is `smoothstep(0.13, 0.55)`, then the 8 px ring feather `smoothstep(0.1, 0.8, around)`. No.7–9 then re-harden it with `smoothstep(0.05, 0.55)`, and take edge brightness from the blurred hair average. | shader `198-209`, `483-507`, `547-550` |
| **Flyaways / frizz** | Where mask < 0.92 and hair and background are clearly different colours, pixels matching the local background colour lose coverage. Pixels lying on the line between background and hair colour are treated as mixed (`mixedIn`), and their hair share is recoloured. | shader `224-248`, `520-530` |
| **Fringe / bangs on the forehead** | **No fringe-specific logic.** A fringe keeps colour only if the model labels it hair *and* it survives: `protectSkin` (face-skin > hair), the colour skin veto, the feather's skin pull-back, and `dropStrayBlobs` if the fringe forms its own component smaller than 15% of the main hair. | as above, plus engine `1314-1347` |
| **Hair over the ears** | No ear-specific logic. Same rules as the face edge. | — |
| **Stray dark patches** (collar, shadows) | `dropStrayBlobs` | engine `1314-1347` |
| **Hand in front of the hair** | Skin colour veto. Coverage drops at once in STEADY when it falls by more than 0.2. | shader `257-265`, `313` |

Coverage decision code, shared by the STEADY and COMPOSITE passes:

`src/lib/ar/hair-shaders.ts` lines 178–268:

```ts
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
      * smoothstep(0.62, 0.8, brightness) * (1.0 - smoothstep(1.7, 2.1, brightness));
    vec3 fromHair = source - hairHere;
    cover *= 1.0 - uSkin.a * skinLike * smoothstep(0.015, 0.05, dot(fromHair, fromHair));
  }

  return vec2(cover, mixedIn);
}`;
```

---

## 8. Lighting

**The sun button ("Screen light")** is **UI only**. It turns the modal backdrop white and draws a white inset glow over the preview, so the phone screen lights the user's face in a dark room. It does not touch the engine or the shader. It is offered automatically when the engine reports `lowLight`.

`src/components/ar/hair-try-on-modal.tsx` lines 127–130:

```tsx
  const [lightTip, setLightTip] = useState(false);
  // Screen light: the screen glows white around the picture to light the shopper's face in a
  // dark room, so the camera sees their hair. It only changes the screen, never the try-on itself.
  const [screenLight, setScreenLight] = useState(false);
```

`src/components/ar/hair-try-on-modal.tsx` lines 444–477:

```tsx
  const glowing = screenLight && view === "camera";

  const hint: { icon: typeof Sun; text: string; offerLight?: boolean } | null = !live
    ? null
    : !info.hairVisible
      ? { icon: ScanFace, text: "We can't see your hair. Move back so all of it is in view." }
      : info.lowLight && view === "camera" && !glowing
        ? { icon: Lightbulb, text: "It's too dark to see your shade clearly.", offerLight: true }
        : info.lowLight && !glowing
          ? { icon: Lightbulb, text: "It's a little dark. A brighter photo will show the shade better." }
          : lightTip
            ? { icon: Lightbulb, text: "For the truest colour, face a window or a soft, even light." }
            : null;

  const issue = PROBLEMS[problem];

  return createPortal(
    // data-lenis-prevent: locking body scroll stops Lenis, which then swallows wheel and touch
    // events; this lets the shade list scroll on its own
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="try-on-title"
      tabIndex={-1}
      data-lenis-prevent
      onKeyDown={trapFocus}
      className="fixed inset-0 z-[95] flex items-stretch justify-center outline-none"
    >
      <div
        className={`absolute inset-0 transition-colors duration-300 ${glowing ? "bg-white" : "bg-obsidian/85 backdrop-blur-sm"}`}
        onClick={onClose}
        aria-hidden="true"
      />
```

`src/components/ar/hair-try-on-modal.tsx` lines 490–496:

```tsx
            {glowing && (
              <div
                aria-hidden="true"
                className="absolute inset-0 z-[5] pointer-events-none"
                style={{ boxShadow: "inset 0 0 0 16px #fff, inset 0 0 80px 36px rgba(255,255,255,0.85)" }}
              />
            )}
```

`src/components/ar/hair-try-on-modal.tsx` lines 596–608:

```tsx
              <div className="flex items-center gap-2 pointer-events-auto">
                {view === "camera" && (
                  <button
                    type="button"
                    onClick={() => setScreenLight((on) => !on)}
                    aria-pressed={screenLight}
                    aria-label="Screen light"
                    title={screenLight ? "Turn off screen light" : "Screen light: brighten your face in a dark room"}
                    className={`${ROUND_BUTTON} ${screenLight ? "!bg-pantone-yellow" : ""}`}
                  >
                    <Sun className="w-[18px] h-[18px]" />
                  </button>
                )}
```

**Auto exposure and white balance.**

- **Camera.** No `getUserMedia` constraints for exposure, white balance or torch. The device's own auto exposure and auto white balance apply.
- **Engine measurements.** `measureScene` reads a 48×48 thumbnail of the whole frame every 4th measurement and produces three values:
  - `exposure = clamp(sqrt(p97 / 0.72), 0.75, 1.15)`;
  - `tint`, a gentle colour cast (±12%, × 0.6) from bright, unclipped surfaces that are not hair or skin;
  - `lowLight`, true when p97 < 0.42, which drives the hint.
- **Where they go.** `exposure` and `tint` feed **only** `buildToneLut` and the depth-level estimate. The LUT colour is not used by any dye shade, so **neither `natural()` nor `liftToShade()` is adjusted for scene exposure or white balance**.

`src/lib/ar/hair-try-on-engine.ts` lines 1509–1582:

```ts
  /**
   * How well lit the scene is, and the colour of its light. Read from a thumbnail of the
   * whole picture rather than from the head crop: the crop moves and resizes as the head
   * does, and the shade's brightness would shift with it.
   */
  private measureScene(source: Source, face: Float32Array | undefined, body: Float32Array | undefined, instant: boolean) {
    this.sceneCtx.drawImage(source.element, 0, 0, SCENE, SCENE);
    const pixels = this.sceneCtx.getImageData(0, 0, SCENE, SCENE).data;
    const hist = this.sceneHist.fill(0);
    const roi = this.roi;
    const matte = this.matte;
    const brightFloor = this.brightFloor;
    let lightR = 0;
    let lightG = 0;
    let lightB = 0;
    let lightCount = 0;

    for (let y = 0; y < SCENE; y++) {
      // Where this thumbnail row falls in the head crop's mask, if at all
      const my = Math.floor(((((y + 0.5) / SCENE) * source.height - roi.y) / roi.size) * MASK);
      for (let x = 0; x < SCENE; x++) {
        const o = (y * SCENE + x) * 4;
        const r = pixels[o];
        const g = pixels[o + 1];
        const b = pixels[o + 2];
        const level = (r * 77 + g * 150 + b * 29) >> 8;
        hist[level]++;

        if (level < brightFloor || r >= 250 || g >= 250 || b >= 250) continue;
        // Bright, unclipped surfaces that aren't hair or skin show the colour of the light
        const mx = Math.floor(((((x + 0.5) / SCENE) * source.width - roi.x) / roi.size) * MASK);
        if (mx >= 0 && mx < MASK && my >= 0 && my < MASK) {
          const i = my * MASK + mx;
          if (matte[i] > 0.1 || (face !== undefined && face[i] > 0.2) || (body !== undefined && body[i] > 0.2)) continue;
        }
        lightR += r;
        lightG += g;
        lightB += b;
        lightCount++;
      }
    }

    const scene = [0, 0];
    quantiles(hist, SCENE * SCENE, [0.85, 0.97], scene);
    this.brightFloor = Math.round(scene[0] * 255);

    const ease = instant ? 1 : 0.2;
    // Light the shade as the scene is lit: brighter where the scene has brighter surfaces than
    // the photos the shade tones came from, dimmer where it has none
    const exposure = clamp(Math.sqrt(scene[1] / WORN_TONES_SCENE_WHITE), 0.75, 1.15);
    // Small wobbles (the camera's own exposure hunting) are ignored outright
    if (instant || Math.abs(exposure - this.exposure) > 0.02) {
      this.exposure += (exposure - this.exposure) * ease;
      this.lutStale = true;
    }

    if (lightCount > 12) {
      const mean = (lightR * 0.299 + lightG * 0.587 + lightB * 0.114) / lightCount || 1;
      const sums = [lightR, lightG, lightB];
      for (let c = 0; c < 3; c++) {
        // Lean only gently toward the light's colour; a coloured wall shouldn't dye the hair
        const cast = 1 + (clamp(sums[c] / lightCount / mean, 0.88, 1.12) - 1) * 0.6;
        if (instant || Math.abs(cast - this.tint[c]) > 0.01) {
          this.tint[c] += (cast - this.tint[c]) * ease;
          this.lutStale = true;
        }
      }
    }

    // Judged by the brightest things in view, not the average: a head of black hair
    // filling the frame makes the picture dark overall without the light being poor
    const dim = scene[1] < 0.42;
    this.infoVotes.lowLight = clamp(this.infoVotes.lowLight + (dim ? 2 : -2), 0, 12);
  }
```

---

## 9. Files

| File | Role |
|---|---|
| `src/lib/ar/hair-try-on-engine.ts` | The engine. Camera and photo input, MediaPipe set-up, head crop and tracking, CPU mask processing (temporal smoothing, look-ahead, stray blobs, face-skin protection), hair, skin and scene measurement, WebGL2 set-up, and every render pass. Also sets the uniforms. |
| `src/lib/ar/hair-shaders.ts` | All GLSL. Vertex shader, fallback matte, guided filter (moments and coefficients), colour fields, `HAIR_COVER` coverage rules, STEADY temporal pass, COMPOSITE with `natural()` and `liftToShade()`. |
| `src/lib/ar/shade-profiles.ts` | Per-shade render data: profile type, `SWATCH_OKLAB`, `WORN_TONES`, `LIFT_SHADES`, `lighten`. Also the depth-level estimate and the swatch-photo fallback for shades without measured tones. |
| `src/lib/ar/tone-curve.ts` | Builds the 256-entry tone LUT from worn tones, hair quantiles, exposure and tint. In practice only Clear uses it (dye shades bypass its colour). |
| `src/lib/ar/oklab.ts` | sRGB ↔ OKLab helpers on the CPU (swatch LCh, per-pixel OKLab L for `hairMeanL`). |
| `src/lib/ar/tuning.ts` | Global defaults (`lift`, `strength`, `chromaFloor`, `maskThreshold`, `guidedRadius`, `feather`) and the `?tune` slider ranges. |
| `src/data/shades.ts` | Local catalogue: shade ids, names, catalogue hex, swatch and model image paths, and `swatchThumbnail()`. |
| `src/lib/shopify/catalog.ts` | When connected to Shopify, rebuilds shades from it (ids `shade-N`; may override `hex` and `swatchThumb`). |
| `src/components/ar/hair-try-on.tsx` | Lazy-loads the modal (no SSR); `HIDDEN_TRY_ON_SHADES` / `canTryOnShade`. |
| `src/components/ar/hair-try-on-modal.tsx` | The try-on UI. Creates the engine, sends the selected shade's profile, camera and photo controls, compare slider, screen light, `?tune` sliders and stats. |
| `src/components/ar/try-on-test-grid.tsx`, `src/app/try-on-test/page.tsx` | Dev test page `/try-on-test`: renders every shade on fixed photos and reports brightness shift and a contrast ratio. |
| `src/components/ar/try-on-consent.tsx` | Camera and photo consent card (no rendering role). |
| `public/mediapipe/0.10.17/wasm/*`, `public/mediapipe/models/selfie_multiclass_256x256.tflite` | Self-hosted MediaPipe runtime and segmentation model. |
| `public/images/products/swatches/clean/circle_shade_*.png` | Swatch photos the `SWATCH_OKLAB` values were measured from; also the UI thumbnails. |
| `public/images/results/model_shade_*.jpg` | On-model photos the `WORN_TONES` were measured from. |
| `next.config.ts` | Year-long cache headers for `/mediapipe/*`. |

---

## Likely causes of each symptom (No.7–9, working tree)

This section is my reading of the code. It has not been confirmed by rendering frames.

### Strand texture lost (flat filter)

- **No original pixel is left.** `liftToShade` replaces 100%, where No.1–6 keep 25% (sections 5.1 b and 5.2).
- **Every pixel has the same chromaticity.** Real lightened hair varies in chroma from shadow to highlight (see `WORN_TONES`: deep saturated shadows, pale highlights). Here only luminance varies, and only at `rel^0.8`.
- **Crushed shadows go flat.** `rel` is floored at 0.03. On dark hair, the darkest strands (below 3% of the mean) all become one value. Camera noise and 8-bit steps in dark hair are scaled up by about `tL / hairMeanLin`. For dark hair at 0.03 against No.7 at 0.345, that is about 11×.
- **Edges and skin-adjacent hair use a blurred colour.** Pixels with `coverRaw < 0.95` take their brightness partly or fully from `nearby(uHairField)`, a mip-blurred average. That is the whole 8 px feather band, and everything next to skin, where the pull-back caps `coverRaw` at about 0.75. That band therefore has no strand texture.

### Peach/orange colour

- **The target is the flat-lit catalogue hex at full luminance.** That is 2.6–4.3× brighter than the brand's measured worn tones for the same shades.
- **It sits in the skin range.** At OKLab hue 65–69°, chroma about 0.05–0.075 and L 0.70–0.85, the colour sits in the range of skin tones.
- **The source file itself warns about this.** Swatch tones painted onto hair look "flat, wig-like" (`shade-profiles.ts` header).
- **No scene correction.** The scene tint and exposure are not applied on this path.

### Hard, helmet-like edge

- `cover = smoothstep(0.05, 0.55, cover)` pushes any pixel at 55% coverage or more to full coverage.
- A light colour at 100% opacity against a dark background has no partial blend to soften the boundary.
- The edge band takes a flat, blurred colour, which reads as a solid shell.

### Dark fringe strands on the forehead

- **Face-skin protection.** `protectSkin` caps hair wherever the model's face-skin confidence is higher. Sparse fringe over the forehead often scores as skin.
- **Skin colour veto.** It removes pixels with skin colouring at 0.62–2.1× skin brightness, which includes thin strands mixed with skin.
- **Feather fade.** Coverage still fades within 8 px of the hair edge.
- **Model resolution.** The model sees the head at 256 px across a crop 1.55× the head's size, so strands thinner than about one mask pixel are not detected at all.
- **Stray blob removal.** If the fringe is a separate component under 15% of the main hair, `dropStrayBlobs` deletes it.
- **Visibility.** With a dark shade these misses are invisible. With a light shade any uncoloured strand shows as a dark line.
