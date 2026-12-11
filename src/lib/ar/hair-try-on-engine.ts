/**
 * Hair colour try-on engine.
 *
 * Takes a camera feed or a photo and redraws it on a canvas with the hair in a
 * chosen shade. Everything runs in the browser; no picture leaves the device.
 *
 * Per frame:
 *  1. Crop the picture to a square around the head and run MediaPipe's
 *     multiclass selfie model on it, which marks every pixel as hair, face,
 *     skin, clothes or background. Cropping to the head (instead of feeding
 *     the whole frame) gives the 256px model far more pixels of hair to work
 *     with, so the mask is sharper.
 *  2. Steady the mask against the previous frame so it doesn't shimmer.
 *  3. Measure how bright the wearer's hair and the scene are, their skin tone,
 *     and zones of grey regrowth; rebuild the tone lookup table for the chosen
 *     shade (see tone-curve.ts).
 *  4. Draw: refine the mask down to single strands, hold it still where the
 *     picture is still, recolour and composite (see hair-shaders.ts).
 */

import type { ImageSegmenter, ImageSegmenterResult } from "@mediapipe/tasks-vision";
import {
  COEFFICIENTS_FRAGMENT,
  COMPOSITE_FRAGMENT,
  FIELDS_FRAGMENT,
  MATTE_FRAGMENT,
  MOMENTS_FRAGMENT,
  STEADY_FRAGMENT,
  VERTEX,
} from "./hair-shaders";
import {
  HairShadeProfile,
  Rgb,
  STOP_QUANTILES,
  WORN_TONES_SCENE_WHITE,
  levelFromHairTone,
} from "./shade-profiles";
import { LUT_SIZE, buildToneLut, lightDenoise } from "./tone-curve";
import { oklabLightness } from "./oklab";
import { DEFAULT_TUNING, type TryOnTuning } from "./tuning";

/*
 * MediaPipe's runtime and model, served from public/mediapipe.
 *
 * The wasm files are copies of node_modules/@mediapipe/tasks-vision/wasm and must match the
 * installed package version, which is why their folder is named after it. Browsers keep
 * everything under /mediapipe for a year (see next.config.ts), so never replace a file in
 * place: when the package is upgraded, copy its wasm folder into a new version folder and
 * update the path here; give a new model file a new name.
 */
const WASM_PATH = "/mediapipe/0.10.17/wasm";
const MODEL_URL = "/mediapipe/models/selfie_multiclass_256x256.tflite";
const MODEL_BYTES = 16_371_837;

/*
 * Comparison option (page opened with ?hairModel=512): MediaPipe's dedicated hair model
 * (512 x 512) gives the hair mask instead; the multiclass model still gives face and body skin.
 * Its answer is averaged down to MASK, so everything after it is unchanged.
 */
const HAIR_MODEL_URL = "/mediapipe/models/hair_segmenter.tflite";
const HAIR_MODEL_SIZE = 512;
const USE_HAIR_MODEL =
  typeof window !== "undefined" && new URLSearchParams(window.location.search).get("hairModel") === "512";

/** The model's input and output size, in pixels */
const MASK = 256;
const MASK_PIXELS = MASK * MASK;
/**
 * How many frames late the camera is shown (one frame is about 33 ms, too little to notice).
 * The wait lets each picture's mask be checked against the next frame before it is drawn.
 */
const CAMERA_DELAY = 1;

/*
 * Keeping the live camera smooth on slower phones (many Android phones).
 *  - The model runs on the GPU. Reading its mask back straight away makes the page wait
 *    until the GPU has finished, which can take longer than a frame and drag the whole video
 *    down to the model's speed. So on camera frames the model is started on one frame and
 *    its mask read at the start of the next, when it has had a frame's time to finish. The
 *    camera is shown CAMERA_DELAY (one) frame late, so that mask is for the very picture on
 *    screen.
 *  - The model still runs on every frame. Running it less often was tried: the mask then
 *    lags a moving head and the colour drops off the moving hair.
 */
/** Frames closer together than this are skipped (60 fps cameras: handle about 30 a second) */
const MIN_FRAME_MS = 26;
/** The first model runs are slow while the GPU warms up; they're left out of the timings */
const WARM_UP_RUNS = 4;
/** Mask level (0–255) counted as hair when looking for stray patches */
const BLOB_LEVEL = 77;
/**
 * The model's mask is smoothed against its previous answer only where the picture is still.
 * A mask pixel counts as moving when the picture around it (3x3 mean) changed by more than
 * MOVE_LEVEL brightness levels (of 255) since the last model run, and so does anything within
 * MOVE_GROW mask pixels of it (the mask's edge moves with what is beside it).
 */
const MOVE_LEVEL = 6;
const MOVE_GROW = 1;
/** The motion test runs at half the mask's size (MOVE_GROW is in these pixels): plenty for motion */
const MOVE_SIDE = MASK / 2;
const MOVE_PIXELS = MOVE_SIDE * MOVE_SIDE;
/*
 * A model answer whose hair area suddenly falls below HOLD_SHRINK, or rises above HOLD_GROW,
 * times its recent average is taken for a misfire (a blurred frame, a hand passing): the last
 * mask, moved with the head, is kept instead, for at most HOLD_FRAMES frames in a row.
 */
const HOLD_SHRINK = 0.6;
const HOLD_GROW = 1.6;
const HOLD_FRAMES = 3;
/**
 * No hold when more than this share of the crop moved since the last model run: the camera
 * or the whole head is moving, the old mask is in the wrong place, and keeping it left a
 * ghost of the hair hanging where the head had been.
 */
const HOLD_MAX_MOVED = 0.3;

/** The crop is divided into ZONES x ZONES cells to find zones of grey regrowth */
const ZONES = 32;
const ZONE_SHIFT = 3; // log2(MASK / ZONES)
const ZONE_CELLS = ZONES * ZONES;

/** Longest side of: the fallback mask, the local-colour pictures, the guided filter's working pictures, the steadied mask */
const MATTE_MAX = 768;
const FIELDS_MAX = 192;
const GUIDE_MAX = 320;
const STEADY_MAX = 1280;
/** Longest side of an uploaded photo, and of the canvas */
const PHOTO_MAX = 1600;
const CANVAS_MAX = 1600;

/** Side of the thumbnail of the whole picture used to judge the scene's light */
const SCENE = 48;
/** The scene's light is re-read on every Nth measuring frame; it changes slowly */
const SCENE_EVERY = 4;

/** Share of the previous frame's mask and brightness kept wherever the picture hasn't moved */
const STEADY_HOLD = 0.78;

const BACKDROP: Rgb = [13 / 255, 21 / 255, 28 / 255]; // obsidian

/** Hair brightness assumed until the wearer's hair has been measured (mid brown) */
const DEFAULT_HAIR = [0.04, 0.08, 0.12, 0.17, 0.24, 0.33, 0.5];
/** The same, as OKLab lightness (light shades work in OKLab) */
const DEFAULT_HAIR_L = DEFAULT_HAIR.map((v) => {
  const byte = Math.round(v * 255);
  return oklabLightness(byte, byte, byte);
});

/** Light shades (No.7+): margin (0–255) by which face skin must beat hair before capping hairline roots */
const SKIN_MARGIN = 45;
/** Half-width, in mask pixels, of the box over which "is this pixel surrounded by hair" is judged (see updateSkinBright) */
const SKIN_AROUND = 12;
/** How many frames ahead the head crop is placed when the head is moving (see trackHead) */
const HEAD_LEAD = 2;
/** Fewer face-skin pixels than this in the crop (of 256 x 256) counts as no face there */
const FACE_MIN_PIXELS = 60;

export type TryOnErrorCode =
  | "unsupported"
  | "load-failed"
  | "camera-denied"
  | "camera-missing"
  | "camera-busy"
  | "photo-failed"
  | "context-lost";

export class TryOnError extends Error {
  constructor(
    public code: TryOnErrorCode,
    message: string
  ) {
    super(message);
    this.name = "TryOnError";
  }
}

export interface TryOnFrameInfo {
  /** False when no hair can be found in the picture */
  hairVisible: boolean;
  /** True when the scene is too dark for a trustworthy colour */
  lowLight: boolean;
  /**
   * The depth level the wearer's own hair looks like (1 = black … 10 = lightest blonde),
   * or null before it has been measured. An estimate, good to about a level either way.
   */
  hairLevel: number | null;
}

/**
 * Test harness only (/try-on-test): one drawn camera frame. `pixels` (RGBA, `width` x `height`,
 * rows bottom-up as WebGL reads them) holds in R how much of each pixel is coloured and in G the
 * picture's brightness; `raw` is the model's own hair score for this very frame (MASK x MASK, in
 * the crop `roi`, in picture pixels of a `frameWidth` x `frameHeight` picture).
 */
export interface TryOnProbeFrame {
  pixels: Uint8Array;
  width: number;
  height: number;
  raw: Float32Array;
  roi: { x: number; y: number; size: number };
  frameWidth: number;
  frameHeight: number;
}

/** Longest side of the test harness's read-back (see TryOnProbeFrame) */
const PROBE_MAX = 480;

export interface HairTryOnEngineOptions {
  /** Element the preview canvas is added to (and fills) */
  container: HTMLElement;
  /** A <video> kept in the page (iOS only plays camera video that is in the document) */
  video: HTMLVideoElement;
  /** Accessible description of the preview */
  label?: string;
  onInfo?: (info: TryOnFrameInfo) => void;
  onError?: (error: TryOnError) => void;
}

interface Source {
  kind: "camera" | "photo";
  element: HTMLVideoElement | HTMLCanvasElement;
  width: number;
  height: number;
  mirror: boolean;
}

/** Square crop of the picture, in picture pixels; may overhang the edges */
interface Roi {
  x: number;
  y: number;
  size: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** sRGB byte → linear, with the same 2.2 power liftToShade uses (hair-shaders.ts) */
const HAIR_LINEAR = Float32Array.from({ length: 256 }, (_, v) => Math.pow(v / 255, 2.2));

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new TryOnError("unsupported", `Shader failed to compile: ${log}`);
  }
  return shader;
}

interface Program {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
}

function link(gl: WebGL2RenderingContext, fragment: string, uniforms: string[]): Program {
  const program = gl.createProgram()!;
  const vs = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fragment);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.bindAttribLocation(program, 0, "aPosition");
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new TryOnError("unsupported", `Shader failed to link: ${gl.getProgramInfoLog(program)}`);
  }
  const locations: Program["uniforms"] = {};
  for (const name of ["uFlipY", ...uniforms]) locations[name] = gl.getUniformLocation(program, name);
  return { program, uniforms: locations };
}

/** Uniforms of the coverage decision that the steady and composite passes share */
const COVER_UNIFORMS = ["uHairRange", "uHairField", "uBackField", "uSkin", "uSkinVeto", "uThreshold"];

/** Reads the brightness below which each share `qs` of the histogram's weight falls. */
function quantiles(hist: ArrayLike<number>, total: number, qs: readonly number[], out: Float32Array | number[]) {
  let seen = 0;
  let q = 0;
  for (let bin = 0; bin < 256 && q < qs.length; bin++) {
    const count = hist[bin];
    while (q < qs.length && seen + count >= qs[q] * total) {
      out[q++] = (bin + (count > 0 ? (qs[q - 1] * total - seen) / count : 0)) / 255;
    }
    seen += count;
  }
  while (q < qs.length) out[q++] = 1;
}

const sameRoi = (a: Roi, b: Roi) => a.x === b.x && a.y === b.y && a.size === b.size;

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

/**
 * Grows the non-zero area of a square mask by `radius` pixels (a square neighbourhood), in place.
 * Kept separate from minFilter, with its comparison written out, so neither slows the other.
 */
function growMask(values: Uint8Array, scratch: Uint8Array, radius: number, side = MASK) {
  for (let pass = 0; pass < 2; pass++) {
    const from = pass === 0 ? values : scratch;
    const to = pass === 0 ? scratch : values;
    // Rows, then columns: each output is set if anything within `radius` along the line is
    const step = pass === 0 ? 1 : side;
    const line = pass === 0 ? side : 1;
    for (let a = 0; a < side; a++) {
      const start = a * line;
      let lastSet = -radius - 1;
      // Forward: distance from the last set pixel behind
      for (let b = 0; b < side; b++) {
        if (from[start + b * step]) lastSet = b;
        to[start + b * step] = b - lastSet <= radius ? 255 : 0;
      }
      // Backward: and from the next set pixel ahead
      let nextSet = side + radius;
      for (let b = side - 1; b >= 0; b--) {
        if (from[start + b * step]) nextSet = b;
        if (nextSet - b <= radius) to[start + b * step] = 255;
      }
    }
  }
}

/** Moves a square grid of values (`side` x `side`) from one crop of the picture to another. */
function recrop(from: Float32Array, to: Float32Array, side: number, previous: Roi, next: Roi, outside: number) {
  const step = next.size / previous.size;
  const originX = ((next.x - previous.x) / previous.size) * side + 0.5 * step - 0.5;
  const originY = ((next.y - previous.y) / previous.size) * side + 0.5 * step - 0.5;
  for (let y = 0, i = 0; y < side; y++) {
    const fy = originY + y * step;
    const iy = Math.floor(fy);
    const ty = fy - iy;
    for (let x = 0; x < side; x++, i++) {
      const fx = originX + x * step;
      const ix = Math.floor(fx);
      if (ix < 0 || iy < 0 || ix >= side - 1 || iy >= side - 1) {
        to[i] = outside;
        continue;
      }
      const tx = fx - ix;
      const o = iy * side + ix;
      const upper = from[o] + (from[o + 1] - from[o]) * tx;
      const lower = from[o + side] + (from[o + side + 1] - from[o + side]) * tx;
      to[i] = upper + (lower - upper) * ty;
    }
  }
}

async function fetchModel(onProgress?: (fraction: number) => void): Promise<Uint8Array> {
  const response = await fetch(MODEL_URL);
  if (!response.ok) throw new Error(`Model request failed (${response.status})`);
  if (!response.body) return new Uint8Array(await response.arrayBuffer());

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onProgress?.(Math.min(0.97, received / MODEL_BYTES));
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** Opens a photo upright (phones store rotation separately from the pixels). */
async function decodePhoto(file: Blob): Promise<ImageBitmap | HTMLImageElement> {
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    // Older Safari, and formats only <img> can open
    const url = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      if (!image.naturalWidth) throw new Error("empty image");
      return image;
    } catch {
      throw new TryOnError("photo-failed", "That file couldn't be opened as a photo.");
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

export class HairTryOnEngine {
  private canvas: HTMLCanvasElement;
  private video: HTMLVideoElement;
  private onInfo?: (info: TryOnFrameInfo) => void;
  private onError?: (error: TryOnError) => void;

  // ---- graphics. Texture units: 0 picture, 1 model mask, 2 tone table, 3 fallback mask or
  // guided-filter rule, 4 grey zones, 5 hair colours, 6 background colours, 7 previous picture,
  // 8 steadied mask, 9-12 guided-filter moments
  private gl: WebGL2RenderingContext | null = null;
  /** True when the strand-level, steadied pipeline can run (needs half-float render targets) */
  private precise = false;
  private matteProgram: Program | null = null;
  private momentsProgram: Program | null = null;
  private coefficientsProgram: Program | null = null;
  private steadyProgram: Program | null = null;
  private fieldsProgram!: Program;
  private compositeProgram!: Program;
  private triangle: WebGLBuffer | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private textures: WebGLTexture[] = [];
  private framebuffers: WebGLFramebuffer[] = [];

  /**
   * The last three camera pictures; frameIndex is the newest. The camera is shown one
   * frame late (CAMERA_DELAY), so the mask of the picture on screen can also be checked
   * against the frame that came after it.
   */
  private frameTexes: WebGLTexture[] = [];
  private frameIndex = 0;
  private framesLoaded = 0;
  private maskTex: WebGLTexture | null = null;
  /** The face mask for the composite (light shades keep their skin rules to the face with it) */
  private faceTex: WebGLTexture | null = null;
  private faceStale = true;
  private lutTex: WebGLTexture | null = null;
  private zoneTex: WebGLTexture | null = null;
  private matteTex: WebGLTexture | null = null;
  private matteFbo: WebGLFramebuffer | null = null;
  private matteWidth = 0;
  private matteHeight = 0;
  private hairFieldTex: WebGLTexture | null = null;
  private backFieldTex: WebGLTexture | null = null;
  private fieldsFbo: WebGLFramebuffer | null = null;
  private fieldsWidth = 0;
  private fieldsHeight = 0;
  private momentTexes: WebGLTexture[] = [];
  private momentsFbo: WebGLFramebuffer | null = null;
  private fitTex: WebGLTexture | null = null;
  private fitFbo: WebGLFramebuffer | null = null;
  private guideWidth = 0;
  private guideHeight = 0;
  /** The steadied mask now and one frame ago; steadyIndex says which is which */
  private steadyTexes: WebGLTexture[] = [];
  private steadyFbos: WebGLFramebuffer[] = [];
  private steadyIndex = 0;
  private steadyWidth = 0;
  private steadyHeight = 0;
  /** True until the steadied mask has one frame of history to blend with */
  private steadyFresh = true;

  private segmenter: ImageSegmenter | null = null;
  /** ?hairModel=512 only: the dedicated hair model, its input crop, and its latest answer at MASK size */
  private hairSegmenter: ImageSegmenter | null = null;
  private hairCanvas: HTMLCanvasElement | null = null;
  private hairCtx: CanvasRenderingContext2D | null = null;
  private hairFromModel = new Float32Array(MASK_PIXELS);
  private hasHairFromModel = false;
  private loading: Promise<void> | null = null;
  private hairIndex = 1;
  private faceIndex = 3;
  private bodyIndex = 2;
  private lastTimestamp = 0;

  private source: Source | null = null;
  private stream: MediaStream | null = null;
  private frameCallback = 0;
  private animation = 0;
  private usesVideoFrames = false;
  private destroyed = false;
  /** Counts camera / photo requests, so a slow one can tell it has been superseded */
  private request = 0;

  // The head crop fed to the model
  private roiCanvas: HTMLCanvasElement;
  private roiCtx: CanvasRenderingContext2D;
  /** Captured once per camera frame; retained until that frame's pending result is consumed. */
  private cameraCanvas: HTMLCanvasElement;
  private cameraCtx: CanvasRenderingContext2D;
  private roi: Roi = { x: 0, y: 0, size: 1 };
  /** The crop the current mask was made from (the crop itself may already have moved on) */
  private maskRoi: Roi = this.roi;
  /** Part of the crop that holds real picture (the rest is padding past the frame edge) */
  private filled = { x0: 0, y0: 0, x1: MASK, y1: MASK };
  private lostFrames = 0;
  /** Middle of the head last frame, in picture pixels, and how far it moves a frame (eased) */
  private headCentre: { x: number; y: number } | null = null;
  private headVelocity = { x: 0, y: 0 };
  /** Frames in a row the crop has held no face (see trackHead) */
  private facelessFrames = 0;

  // The model's hair mask, steadied over time
  private matte = new Float32Array(MASK_PIXELS);
  private matteScratch = new Float32Array(MASK_PIXELS);
  private maskBytes = new Uint8Array(MASK_PIXELS);
  private hasMatte = false;
  /** Brightness of the crop the model last saw, and of the one before (see markMoved) */
  private cropLuma = new Float32Array(MOVE_PIXELS);
  private prevCropLuma = new Float32Array(MOVE_PIXELS);
  private cropScratch = new Float32Array(MOVE_PIXELS);
  private cropChange = new Float32Array(MOVE_PIXELS);
  private cropRows = new Float32Array(MOVE_PIXELS);
  private prevCropRoi: Roi | null = null;
  private moved = new Uint8Array(MOVE_PIXELS);
  private movedScratch = new Uint8Array(MOVE_PIXELS);
  /** Recent hair area in picture pixels (eased), and frames held in a row (see HOLD_SHRINK) */
  private hairAreaAverage = 0;
  private heldFrames = 0;
  /** Share of the crop that moved since the model's last run (see markMoved; 1 when unknown) */
  private movedShare = 1;

  // What was measured about the wearer's hair
  private hairTones = Float32Array.from(DEFAULT_HAIR);
  private measured = new Float32Array(STOP_QUANTILES.length);
  /** OKLab lightness of the hair at each of STOP_QUANTILES (light shades map these onto the worn tones) */
  private hairL = Float32Array.from(DEFAULT_HAIR_L);
  private measuredL = new Float32Array(STOP_QUANTILES.length);
  private hairLHist = new Float32Array(256);
  private hasHairTones = false;
  /** Darkest and brightest hair tones as photographed (before grey zones are toned down) */
  private hairRange = [DEFAULT_HAIR[0], DEFAULT_HAIR[DEFAULT_HAIR.length - 1]];
  private hairHist = new Float32Array(256);

  // ...their skin
  private skin: Rgb = [0.75, 0.57, 0.47];
  private hasSkin = false;
  /** Share of the wearer's own hair that could be mistaken for their skin by colour */
  private skinLookalike = 0;
  /** The same for the hairline rule of light shades, which starts at lower brightness (see hairlineLevels) */
  private hairlineLookalike = 0;

  // ...and the scene's light, read from a thumbnail of the whole picture
  private sceneCanvas: HTMLCanvasElement;
  private sceneCtx: CanvasRenderingContext2D;
  private sceneHist = new Uint32Array(256);
  private sceneCountdown = 0;
  private exposure = 1;
  private tint: Rgb = [1, 1, 1];
  private brightFloor = 200;

  // Per-zone sums of hair brightness, colourfulness and weight, and the resulting tone-down
  private zoneLuma = new Float32Array(ZONE_CELLS);
  private zoneChroma = new Float32Array(ZONE_CELLS);
  private zoneWeight = new Float32Array(ZONE_CELLS);
  private zoneScratch = new Float32Array(ZONE_CELLS);
  private zoneGain = new Float32Array(ZONE_CELLS).fill(1);
  private zoneGainScratch = new Float32Array(ZONE_CELLS);
  private zoneBytes = new Uint8Array(ZONE_CELLS).fill(255);
  private zoneRoi: Roi = this.roi;
  private zoneStale = true;

  // The tone table, eased toward its target so shade changes cross-fade
  private profile: HairShadeProfile | null = null;
  private lutTarget = new Float32Array(LUT_SIZE * 4);
  private lutCurrent = new Float32Array(LUT_SIZE * 4);
  private lutBytes = new Uint8Array(LUT_SIZE * 4);
  private lutStale = true;
  private lutSettled = false;
  private lutSnap = true;
  private denoise = 0;

  private strength = 0;
  private tuning: TryOnTuning = { ...DEFAULT_TUNING };
  /** Mean OKLab lightness of the wearer's hair, weighted by the mask and smoothed over frames */
  private hairMeanL = 0.25;
  /**
   * For No.7–9 (liftToShade): mean linear luminance of the original picture inside the existing
   * mask (read only), from a 32x32 downscale, every 6th camera frame, smoothed. Starts at 0.03.
   */
  private hairMeanLin = 0.03;
  /** Mean of pow(rel, 0.8) over the hair, as liftToShade computes rel; 1 until measured */
  private relGain = 1;
  private hairMeanLinCalls = 0;
  private hairMeanLinLogged = 0;
  private hasHairMean = false;
  private blobLabels = new Int32Array(MASK_PIXELS);
  private blobStack = new Int32Array(MASK_PIXELS);
  /** The model's face-skin mask (0–255, shrunk), in the crop faceRoi */
  private faceMask = new Uint8Array(MASK_PIXELS);
  private faceScratch = new Uint8Array(MASK_PIXELS);
  /**
   * How far each crop pixel is bright enough to be the wearer's skin (0–255), from the same
   * crop as faceMask. The face-skin veto only applies as far as this allows (see applySkin)
   */
  private skinBright = new Uint8Array(MASK_PIXELS).fill(255);
  private skinBrightRoi: Roi = this.roi;
  private hairAround = new Float32Array(MASK_PIXELS);
  private hairAroundRows = new Float32Array(MASK_PIXELS);
  private faceRoi: Roi = this.roi;
  private hasFace = false;
  /** The drawn mask before stray patches and face skin are taken out (redone when the shade changes) */
  private rawBytes = new Uint8Array(MASK_PIXELS);
  private split = -1;
  private frame = 0;
  // Self-pacing (see MIN_FRAME_MS)
  /** Smoothed time per frame for drawing and everything but the model, in ms */
  private baseCost = 0;
  /** Smoothed time per model run (starting it plus reading its mask), in ms */
  private modelCost = 0;
  /** A model run started on a camera frame, read on the next one */
  private pending: {
    result: ImageSegmenterResult;
    /** ?hairModel=512: the hair model's run on the same picture */
    hairResult?: ImageSegmenterResult;
    source: Source;
    steady: boolean;
    measure: boolean;
    startMs: number;
  } | null = null;
  private modelRuns = 0;
  private modelsRead = 0;
  private lastFrameAt = 0;
  private fpsWindow = { start: 0, frames: 0 };
  private shownFps = 0;
  private startMs = 0;
  private readMs = 0;
  private delegate = "";
  private frameStale = true;
  private matteStale = true;
  private drawQueued = false;

  /** Test harness only: called with every drawn camera frame (see TryOnProbeFrame) */
  probe: ((frame: TryOnProbeFrame) => void) | null = null;
  private probeRaw = new Float32Array(MASK_PIXELS);
  private probeRoi: Roi = this.roi;
  private probeReady = false;
  private probeTex: WebGLTexture | null = null;
  private probeFbo: WebGLFramebuffer | null = null;
  private probeBytes = new Uint8Array(0);
  private probeWidth = 0;
  private probeHeight = 0;

  private info: TryOnFrameInfo = { hairVisible: true, lowLight: false, hairLevel: null };
  private infoVotes = { noHair: 0, lowLight: 0 };
  /** Running estimate of the wearer's depth level, before rounding */
  private hairLevel: number | null = null;

  constructor(options: HairTryOnEngineOptions) {
    // A canvas keeps one graphics context for life, so each engine makes its own canvas
    // rather than inheriting one whose context an earlier engine has already released
    this.canvas = document.createElement("canvas");
    this.canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;display:block";
    this.canvas.setAttribute("role", "img");
    this.canvas.setAttribute("aria-label", options.label ?? "Hair colour try-on preview");
    options.container.appendChild(this.canvas);
    this.video = options.video;
    this.onInfo = options.onInfo;
    this.onError = options.onError;

    // Both are read back to measure from, so they are kept in main memory
    this.roiCanvas = document.createElement("canvas");
    this.roiCanvas.width = this.roiCanvas.height = MASK;
    this.roiCtx = this.roiCanvas.getContext("2d", { willReadFrequently: true, alpha: false })!;
    this.roiCtx.imageSmoothingQuality = "medium";
    this.cameraCanvas = document.createElement("canvas");
    this.cameraCtx = this.cameraCanvas.getContext("2d", { alpha: false })!;
    this.sceneCanvas = document.createElement("canvas");
    this.sceneCanvas.width = this.sceneCanvas.height = SCENE;
    this.sceneCtx = this.sceneCanvas.getContext("2d", { willReadFrequently: true, alpha: false })!;

    this.canvas.addEventListener("webglcontextlost", this.handleContextLost);
  }

  /** Downloads the model and gets the graphics pipeline ready. Safe to call more than once. */
  load(onProgress?: (fraction: number) => void): Promise<void> {
    if (!this.loading) {
      this.loading = this.initialise(onProgress).catch((error) => {
        this.loading = null;
        throw error instanceof TryOnError
          ? error
          : new TryOnError("load-failed", error instanceof Error ? error.message : String(error));
      });
    }
    return this.loading;
  }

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

    if (USE_HAIR_MODEL) {
      this.hairSegmenter = await vision.ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: HAIR_MODEL_URL, delegate: this.delegate === "GPU" ? "GPU" : "CPU" },
        runningMode: "VIDEO",
        outputConfidenceMasks: true,
        outputCategoryMask: false,
      });
      this.hairCanvas = document.createElement("canvas");
      this.hairCanvas.width = this.hairCanvas.height = HAIR_MODEL_SIZE;
      this.hairCtx = this.hairCanvas.getContext("2d", { alpha: false });
      this.delegate += " + hair model 512";
    }
    onProgress?.(1);
  }

  /**
   * Start-up check: shown an empty grey picture, a working segmenter is about 90% sure
   * all of it is background (the same in Chrome, Firefox and Safari's engine). A broken
   * one answers with zeros or nonsense.
   */
  private answersSensibly(segmenter: ImageSegmenter): boolean {
    const background = segmenter.getLabels().findIndex((label) => label.toLowerCase() === "background");
    const blank = document.createElement("canvas");
    blank.width = blank.height = MASK;
    const ctx = blank.getContext("2d");
    if (background < 0 || !ctx) return true;
    ctx.fillStyle = "#808080";
    ctx.fillRect(0, 0, MASK, MASK);

    let sureness = NaN;
    const timestamp = Math.max(performance.now(), this.lastTimestamp + 1);
    this.lastTimestamp = timestamp;
    try {
      segmenter.segmentForVideo(blank, timestamp, (result) => {
        const values = result.confidenceMasks?.[background]?.getAsFloat32Array();
        if (!values?.length) return;
        let sum = 0;
        let count = 0;
        for (let i = 0; i < values.length; i += 16, count++) sum += values[i];
        sureness = sum / count;
      });
    } catch {
      return false;
    }
    return sureness > 0.6; // false for NaN as well
  }

  private setUpGraphics() {
    if (this.gl) return;
    const gl = this.canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
    });
    if (!gl) throw new TryOnError("unsupported", "This browser can't run the try-on (WebGL 2 is unavailable).");
    this.gl = gl;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);

    // One triangle that covers the whole target
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    this.triangle = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.triangle);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.precise = this.canDrawToHalfFloat(gl);

    this.fieldsProgram = link(gl, FIELDS_FRAGMENT, ["uFrame", "uMatte", "uPick"]);
    this.compositeProgram = link(gl, COMPOSITE_FRAGMENT, [
      "uFrame",
      "uSteady",
      "uMatte",
      "uPrecise",
      "uLut",
      "uZone",
      "uZoneRoi",
      "uScale",
      "uMirror",
      "uSplit",
      "uStrength",
      "uDenoise",
      "uGloss",
      "uEdgeCap",
      "uBackdrop",
      "uNatural",
      "uHairMeanL",
      "uTargetLCh",
      "uLift",
      "uChromaFloor",
      "uLighten",
      "uMix",
      "uLiftShade",
      "uShadeRgb",
      "uHairMeanLin",
      "uRelGain",
      "uLightShade",
      "uLightDetail",
      "uDetailBoost",
      "uEdgeCapL",
      "uLightDenoise",
      "uProbe",
      "uPullBack",
      "uFeather",
      "uTexel",
      "uFace",
      "uFaceRoi",
      "uHairline",
      ...COVER_UNIFORMS,
    ]);
    if (this.precise) {
      this.momentsProgram = link(gl, MOMENTS_FRAGMENT, ["uFrame", "uMask", "uRoi"]);
      this.coefficientsProgram = link(gl, COEFFICIENTS_FRAGMENT, [
        "uMomentA",
        "uMomentB",
        "uMomentC",
        "uMomentD",
        "uWindowLod",
        "uEpsilon",
      ]);
      this.steadyProgram = link(gl, STEADY_FRAGMENT, [
        "uFrame",
        "uPrevFrame",
        "uFit",
        "uMomentA",
        "uPrevSteady",
        "uFitLod",
        "uHold",
        ...COVER_UNIFORMS,
      ]);
    } else {
      this.matteProgram = link(gl, MATTE_FRAGMENT, [
        "uFrame",
        "uMask",
        "uRoi",
        "uMaskTexel",
        "uGuideLod",
        "uColourFalloff",
      ]);
    }

    const mipmapped = gl.LINEAR_MIPMAP_LINEAR;
    this.frameTexes = Array.from({ length: CAMERA_DELAY + 2 }, () => this.makeTexture(gl, mipmapped));
    this.maskTex = this.makeTexture(gl, gl.LINEAR);
    this.faceTex = this.makeTexture(gl, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(1));
    this.zoneTex = this.makeTexture(gl, gl.LINEAR);
    this.lutTex = this.makeTexture(gl, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, LUT_SIZE, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.lutBytes);

    // Everything drawn into starts as a 2x2 blank, so it can be sampled before its first frame
    const blank = (texture: WebGLTexture, halfFloat: boolean) => {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      if (halfFloat) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 2, 2, 0, gl.RGBA, gl.HALF_FLOAT, null);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(16));
      gl.generateMipmap(gl.TEXTURE_2D);
      return texture;
    };
    this.hairFieldTex = blank(this.makeTexture(gl, mipmapped), false);
    this.backFieldTex = blank(this.makeTexture(gl, mipmapped), false);
    this.fieldsFbo = this.makeFramebuffer(gl);
    this.fieldsWidth = this.fieldsHeight = 2;

    if (this.precise) {
      for (let i = 0; i < 4; i++) this.momentTexes.push(blank(this.makeTexture(gl, mipmapped), true));
      this.momentsFbo = this.makeFramebuffer(gl);
      this.fitTex = blank(this.makeTexture(gl, mipmapped), true);
      this.fitFbo = this.makeFramebuffer(gl);
      this.guideWidth = this.guideHeight = 2;
      for (let i = 0; i < 2; i++) {
        const texture = this.makeTexture(gl, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 2, 2, 0, gl.RGBA, gl.HALF_FLOAT, null);
        this.steadyTexes.push(texture);
        const fbo = this.makeFramebuffer(gl);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        this.steadyFbos.push(fbo);
      }
      this.steadyWidth = this.steadyHeight = 2;
    } else {
      this.matteTex = this.makeTexture(gl, mipmapped);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 2, 2, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(4));
      gl.generateMipmap(gl.TEXTURE_2D);
      this.matteFbo = this.makeFramebuffer(gl);
      this.matteWidth = this.matteHeight = 2;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private makeTexture(gl: WebGL2RenderingContext, minFilter: number): WebGLTexture {
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minFilter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.textures.push(texture);
    return texture;
  }

  private makeFramebuffer(gl: WebGL2RenderingContext): WebGLFramebuffer {
    const framebuffer = gl.createFramebuffer()!;
    this.framebuffers.push(framebuffer);
    return framebuffer;
  }

  /**
   * The strand-level pipeline keeps fine fractions (a mask rule, a running average), which
   * 8-bit pictures are too coarse for. This checks the device can draw into half-float
   * pictures, four at a time, and build their smaller copies.
   */
  private canDrawToHalfFloat(gl: WebGL2RenderingContext): boolean {
    if (!gl.getExtension("EXT_color_buffer_float") && !gl.getExtension("EXT_color_buffer_half_float")) return false;
    if ((gl.getParameter(gl.MAX_DRAW_BUFFERS) as number) < 4) return false;

    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 4, 4, 0, gl.RGBA, gl.HALF_FLOAT, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    while (gl.getError() !== gl.NO_ERROR); // clear anything left over
    gl.generateMipmap(gl.TEXTURE_2D);
    const mipmaps = gl.getError() === gl.NO_ERROR;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(framebuffer);
    gl.deleteTexture(texture);
    return complete && mipmaps;
  }

  /** Sets the shade to wear; null shows the untouched picture. */
  setShade(profile: HairShadeProfile | null) {
    if (profile === this.profile) return;
    const wasLight = this.lightMode;
    const isLight = profile?.kind === "colour" && profile.light === true;
    // Clear (gloss), colour and light-shade tables mean different things, so don't blend between them
    if (!profile || !this.profile || profile.kind !== this.profile.kind || isLight !== wasLight) {
      this.lutSnap = true;
      this.strength = Math.min(this.strength, 0.35);
    }
    this.profile = profile;
    this.lutStale = true;
    if (isLight !== wasLight && this.hasMatte) this.finishMask();
    this.requestDraw();
  }

  /** True while a light shade (No.7 and lighter) is worn: see `light` in shade-profiles.ts */
  private get lightMode(): boolean {
    return this.profile?.kind === "colour" && this.profile.light === true;
  }

  /** Changes how dye shades are laid over the hair (see tuning.ts); unset values keep theirs. */
  setTuning(tuning: Partial<TryOnTuning>) {
    this.tuning = { ...this.tuning, ...tuning };
    this.lutStale = true;
    this.requestDraw();
  }

  /** Shows the untouched picture left of `position` (0–1 across the canvas); null turns it off. */
  setCompare(position: number | null) {
    this.split = position === null ? -1 : clamp(position, 0, 1);
    this.requestDraw();
  }

  /** Call when the canvas element changes size. */
  resize() {
    this.requestDraw();
  }

  /** Resolves true once the camera is live, false if a newer request replaced this one. */
  async startCamera(facing: "user" | "environment" = "user"): Promise<boolean> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new TryOnError("camera-missing", "This browser can't open the camera here.");
    }
    this.stopSource();
    const request = ++this.request;

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        // 30 frames a second is all the try-on uses; some phones would otherwise send 60
        video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      });
    } catch (error) {
      const name = error instanceof DOMException ? error.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        throw new TryOnError("camera-denied", "Camera access was blocked.");
      }
      if (name === "NotFoundError" || name === "OverconstrainedError") {
        throw new TryOnError("camera-missing", "No camera was found.");
      }
      throw new TryOnError("camera-busy", "The camera couldn't be started.");
    }

    if (this.destroyed || request !== this.request) {
      stream.getTracks().forEach((track) => track.stop());
      return false;
    }

    this.stream = stream;
    stream.getVideoTracks()[0]?.addEventListener("ended", () => {
      if (this.stream === stream) {
        this.stopSource();
        this.onError?.(new TryOnError("camera-busy", "The camera stopped."));
      }
    });
    const video = this.video;
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    try {
      await video.play();
    } catch {
      /* A newer play() call (or the modal closing) interrupted this one */
    }
    if (this.destroyed || this.stream !== stream) return false;

    if (!video.videoWidth) {
      await new Promise<void>((resolve) => video.addEventListener("loadeddata", () => resolve(), { once: true }));
      if (this.destroyed || this.stream !== stream) return false;
    }

    // Phones report which way the lens points; laptops don't, and theirs faces the user
    const facingNow = stream.getVideoTracks()[0]?.getSettings().facingMode;
    this.setSource({
      kind: "camera",
      element: video,
      width: video.videoWidth,
      height: video.videoHeight,
      mirror: facingNow ? facingNow === "user" : facing === "user",
    });

    await this.load();
    if (this.destroyed || this.stream !== stream) return false;
    this.usesVideoFrames = typeof video.requestVideoFrameCallback === "function";
    this.scheduleFrame();
    return true;
  }

  /**
   * Test harness only (/try-on-test): plays a recorded video as if it were the camera, at its
   * own speed (or `rate` times it), once. Resolves like startCamera; the video element fires
   * "ended" when it is done. A slower rate lets a slow test machine handle every frame, so the
   * mask sees the motion between frames a 30 fps camera would.
   */
  async playVideo(url: string, rate = 1): Promise<boolean> {
    this.stopSource();
    const request = ++this.request;
    const video = this.video;
    video.srcObject = null;
    video.muted = true;
    video.playsInline = true;
    video.loop = false;
    video.src = url;
    if (video.readyState < 2) {
      await new Promise<void>((resolve) => video.addEventListener("loadeddata", () => resolve(), { once: true }));
    }
    await this.load();
    if (this.destroyed || request !== this.request) return false;
    this.setSource({ kind: "camera", element: video, width: video.videoWidth, height: video.videoHeight, mirror: true });
    this.usesVideoFrames = typeof video.requestVideoFrameCallback === "function";
    video.playbackRate = rate;
    await video.play();
    this.scheduleFrame();
    return true;
  }

  /** Tries the shade on a still photo instead of the camera. Resolves like startCamera. */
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

  /** Stops the camera (and its indicator light). */
  stopSource() {
    this.dropPending();
    if (this.frameCallback) {
      if (this.usesVideoFrames) this.video.cancelVideoFrameCallback(this.frameCallback);
      else cancelAnimationFrame(this.frameCallback);
      this.frameCallback = 0;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
      this.video.srcObject = null;
    }
    // A recorded video played by the test harness (playVideo)
    if (this.video.getAttribute("src")) {
      this.video.pause();
      this.video.removeAttribute("src");
      this.video.load();
    }
    this.probeReady = false;
    this.source = null;
  }

  /** The picture as shown, without the compare split. Photos are saved uncropped. */
  capture(): Promise<Blob> {
    const source = this.source;
    if (!this.gl || !source) return Promise.reject(new TryOnError("photo-failed", "Nothing to capture yet."));

    const { width, height } = this.canvas;
    const split = this.split;
    this.split = -1;
    if (source.kind === "photo") {
      this.canvas.width = source.width;
      this.canvas.height = source.height;
    }
    this.draw(false);

    // toBlob copies the pixels now and encodes later, so the canvas can be put back straight away
    const result = new Promise<Blob>((resolve, reject) => {
      this.canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new TryOnError("photo-failed", "The photo couldn't be saved."))),
        "image/jpeg",
        0.92
      );
    });

    this.split = split;
    if (source.kind === "photo") {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.draw(false);
    return result;
  }

  destroy() {
    this.destroyed = true;
    this.stopSource();
    cancelAnimationFrame(this.animation);
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost);
    this.segmenter?.close();
    this.segmenter = null;
    this.hairSegmenter?.close();
    this.hairSegmenter = null;

    const gl = this.gl;
    if (gl) {
      for (const texture of this.textures) gl.deleteTexture(texture);
      for (const framebuffer of this.framebuffers) gl.deleteFramebuffer(framebuffer);
      gl.deleteBuffer(this.triangle);
      gl.deleteVertexArray(this.vao);
      // Any of these is missing if set-up failed part-way
      for (const made of [
        this.matteProgram,
        this.momentsProgram,
        this.coefficientsProgram,
        this.steadyProgram,
        this.fieldsProgram,
        this.compositeProgram,
      ]) {
        gl.deleteProgram(made?.program ?? null);
      }
      // Hand the graphics memory back now rather than whenever the browser gets round to it
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      this.gl = null;
    }
    this.canvas.remove();
  }

  // ---------------------------------------------------------------- frames

  private handleContextLost = (event: Event) => {
    event.preventDefault();
    this.stopSource();
    this.onError?.(new TryOnError("context-lost", "The graphics context was lost."));
  };

  private setSource(source: Source) {
    this.dropPending();
    this.source = source;
    this.roi = this.fullRoi(source);
    this.hasMatte = false;
    this.prevCropRoi = null;
    this.hairAreaAverage = 0;
    this.heldFrames = 0;
    this.hasFace = false;
    this.faceStale = true;
    this.hasHairMean = false;
    this.hasHairTones = false;
    this.hasSkin = false;
    this.skinLookalike = 0;
    this.hairlineLookalike = 0;
    this.sceneCountdown = 0;
    this.zoneGain.fill(1);
    this.zoneBytes.fill(255);
    this.zoneStale = true;
    this.lostFrames = 0;
    this.headCentre = null;
    this.headVelocity = { x: 0, y: 0 };
    this.facelessFrames = 0;
    this.lastFrameAt = 0;
    this.fpsWindow = { start: 0, frames: 0 };
    this.strength = 0;
    this.framesLoaded = 0;
    this.steadyFresh = true;
    this.frameStale = true;
    this.matteStale = true;
    this.lutStale = true;
    this.lutSnap = true;
    this.infoVotes = { noHair: 0, lowLight: 0 };
    this.hairLevel = null;
    // Whatever was known belonged to the previous picture; the first measurement reports afresh
    this.info = { hairVisible: true, lowLight: false, hairLevel: null };
  }

  private scheduleFrame() {
    if (this.destroyed || this.source?.kind !== "camera") return;
    this.frameCallback = this.usesVideoFrames
      ? this.video.requestVideoFrameCallback(this.onCameraFrame)
      : requestAnimationFrame(this.onCameraFrame);
  }

  private onCameraFrame = () => {
    this.frameCallback = 0;
    const source = this.source;
    if (this.destroyed || !source || source.kind !== "camera") return;

    const started = performance.now();
    if (started - this.lastFrameAt < MIN_FRAME_MS) {
      this.scheduleFrame();
      return;
    }
    this.lastFrameAt = started;

    const video = this.video;
    if (video.readyState >= 2 && video.videoWidth > 0) {
      // Rotating a phone swaps the camera's width and height
      if (video.videoWidth !== source.width || video.videoHeight !== source.height) {
        this.setSource({ ...source, width: video.videoWidth, height: video.videoHeight });
      }
      try {
        // Finish the previous result before overwriting its captured picture. GPU readbacks
        // can take longer than a camera frame, so copying the live video on either side of
        // them would otherwise pair a mask with a different decoded video frame.
        let modelMs = this.collectPending();
        const captured = this.captureCameraFrame(this.source ?? source);
        this.uploadFrame(captured);
        // The face mask and measurements come every other run (see readMasks)
        const t = performance.now();
        this.analyse(true, this.modelRuns % 2 === 0, true, captured);
        modelMs += performance.now() - t;
        this.modelRuns++;
        this.draw(true);
        const base = performance.now() - started - modelMs;
        this.baseCost = this.baseCost ? this.baseCost * 0.85 + base * 0.15 : base;
        this.countFrame(started);
      } catch (error) {
        this.onError?.(
          error instanceof TryOnError
            ? error
            : new TryOnError("load-failed", error instanceof Error ? error.message : String(error))
        );
        return;
      }
      this.frame++;
    }
    this.scheduleFrame();
  };

  /** One immutable input for display, both segmentation models, and later measurements. */
  private captureCameraFrame(source: Source): Source {
    if (this.cameraCanvas.width !== source.width || this.cameraCanvas.height !== source.height) {
      this.cameraCanvas.width = source.width;
      this.cameraCanvas.height = source.height;
    }
    this.cameraCtx.drawImage(source.element, 0, 0, source.width, source.height);
    return { ...source, element: this.cameraCanvas };
  }

  /** Reads the mask of the model run started on the previous frame; returns the ms it took. */
  private collectPending(): number {
    const pending = this.pending;
    if (!pending) return 0;
    this.pending = null;
    const t = performance.now();
    try {
      if (pending.hairResult) this.takeHairModel(pending.hairResult);
      this.readMasks(pending.result, pending.source, pending.steady, pending.measure);
    } finally {
      pending.result.close();
      pending.hairResult?.close();
    }
    const spent = performance.now() - t;
    if (++this.modelsRead > WARM_UP_RUNS) {
      const run = pending.startMs + spent;
      const ease = (old: number, now: number) => (old ? old * 0.85 + now * 0.15 : now);
      this.startMs = ease(this.startMs, pending.startMs);
      this.readMs = ease(this.readMs, spent);
      this.modelCost = ease(this.modelCost, run);
    }
    return spent;
  }

  /** ?hairModel=512: the hair model's answer, averaged down to MASK x MASK, for readMasks. */
  private takeHairModel(result: ImageSegmenterResult) {
    const masks = result.confidenceMasks;
    const mask = masks?.[masks.length - 1]; // the last class is hair
    if (!mask) return;
    const values = mask.getAsFloat32Array();
    const size = mask.width;
    const k = size / MASK;
    if (!Number.isInteger(k) || mask.height !== size) return;
    const out = this.hairFromModel;
    const share = 1 / (k * k);
    for (let y = 0; y < MASK; y++) {
      for (let x = 0; x < MASK; x++) {
        let sum = 0;
        for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) sum += values[(y * k + dy) * size + x * k + dx];
        out[y * MASK + x] = sum * share;
      }
    }
    this.hasHairFromModel = true;
  }

  /** A model run whose picture is gone (new source, camera stopped): its mask is no use. */
  private dropPending() {
    this.pending?.hairResult?.close();
    this.pending?.result.close();
    this.pending = null;
  }

  private countFrame(now: number) {
    const span = this.fpsWindow;
    if (!span.start) span.start = now;
    span.frames++;
    if (now - span.start >= 1000) {
      this.shownFps = Math.round((span.frames * 1000) / (now - span.start));
      this.fpsWindow = { start: now, frames: 0 };
    }
  }

  /**
   * How the live camera is keeping up (shown with ?tune): frames shown per second; how long
   * a model run holds up the page, in ms, split into starting it and reading its mask; the
   * rest of each frame's time; the camera size; and whether the model runs on the GPU.
   */
  get stats() {
    return {
      fps: this.shownFps,
      modelMs: Math.round(this.modelCost),
      startMs: Math.round(this.startMs),
      readMs: Math.round(this.readMs),
      baseMs: Math.round(this.baseCost),
      size: `${this.source?.width ?? 0}x${this.source?.height ?? 0}`,
      delegate: this.delegate,
    };
  }

  /** Redraws a still photo (camera frames redraw themselves). */
  private requestDraw() {
    if (this.drawQueued || this.destroyed || !this.gl) return;
    if (this.source?.kind !== "photo") return;
    this.drawQueued = true;
    this.animation = requestAnimationFrame(() => {
      this.drawQueued = false;
      if (this.destroyed || this.source?.kind !== "photo") return;
      this.draw(true);
      // Keep going until the fade-in and any shade cross-fade have finished
      if (!this.lutSettled || this.strength < 0.999) this.requestDraw();
    });
  }

  // -------------------------------------------------------------- analysis

  private fullRoi(source: Source): Roi {
    const size = Math.max(source.width, source.height);
    return { x: (source.width - size) / 2, y: (source.height - size) / 2, size };
  }

  /**
   * Runs the model on the head crop, then updates the mask, the crop and (optionally) the
   * measurements. `later`: only start it; its mask is read by collectPending next frame.
   */
  private analyse(steady: boolean, measure: boolean, later = false, source = this.source) {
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

    // ?hairModel=512: the same crop at the hair model's size
    const hairModel = this.hairSegmenter;
    if (hairModel && this.hairCtx) {
      const k = HAIR_MODEL_SIZE / MASK;
      this.hairCtx.fillStyle = "#000";
      this.hairCtx.fillRect(0, 0, HAIR_MODEL_SIZE, HAIR_MODEL_SIZE);
      this.hairCtx.drawImage(source.element, sx0, sy0, sx1 - sx0, sy1 - sy0, dx * k, dy * k, dw * k, dh * k);
    }

    if (later) {
      const t = performance.now();
      // Without a callback the masks are copied on the GPU and kept until closed, so this
      // returns without waiting for the model to finish
      const result = segmenter.segmentForVideo(this.roiCanvas, timestamp);
      const hairResult = hairModel ? hairModel.segmentForVideo(this.hairCanvas!, timestamp) : undefined;
      this.pending = { result, hairResult, source, steady, measure, startMs: performance.now() - t };
      return;
    }
    if (hairModel) hairModel.segmentForVideo(this.hairCanvas!, timestamp, (result) => this.takeHairModel(result));
    segmenter.segmentForVideo(this.roiCanvas, timestamp, (result) => this.readMasks(result, source, steady, measure));
  }

  /** The masks are only valid inside this callback, so everything that needs them happens here. */
  private readMasks(result: ImageSegmenterResult, source: Source, steady: boolean, measure: boolean) {
    const masks = result.confidenceMasks;
    const hairMask = masks?.[this.hairIndex];
    if (!masks || !hairMask || hairMask.width !== MASK || hairMask.height !== MASK) return;

    // (?hairModel=512: the dedicated hair model's answer for this same picture instead)
    const hair = this.hairSegmenter && this.hasHairFromModel ? this.hairFromModel : hairMask.getAsFloat32Array();
    if (this.probe && source.kind === "camera") {
      // The model's own answer for the picture about to be drawn, kept for the test harness
      this.probeRaw.set(hair);
      this.probeRoi = this.roi;
      this.probeReady = true;
    }
    const face = steady || measure ? masks[this.faceIndex]?.getAsFloat32Array() : undefined;
    const body = masks[this.bodyIndex]?.getAsFloat32Array();
    const matte = this.matte;
    const bytes = this.maskBytes;
    const blend = steady && this.hasMatte;
    // The crop this mask was made from (still in roiCanvas: the next one is drawn after this)
    const crop = steady ? this.roiCtx.getImageData(0, 0, MASK, MASK).data : null;
    const moved = crop ? this.markMoved(crop) : null;
    // The last mask, moved and scaled to where the hair is now, so smoothing against it doesn't
    // pull the colour back to where the head was
    const held = blend ? this.followHead(hair) : false;

    let x0 = MASK;
    let y0 = MASK;
    let x1 = -1;
    let y1 = -1;
    let hairPixels = 0;
    let facePixels = 0;

    for (let y = 0, i = 0; y < MASK; y++) {
      for (let x = 0; x < MASK; x++, i++) {
        const now = hair[i] > 0 ? Math.min(hair[i], 1) : 0; // also drops NaN
        let value = now;
        if (held) {
          value = matte[i];
        } else if (blend && !moved?.[(y >> 1) * MOVE_SIDE + (x >> 1)]) {
          // Where the picture is still: follow a big change at once (something came in front of
          // the hair) and smooth small ones (the model wavering). The smoothing can be firm
          // because the drawing passes re-fit the mask's edge to each new picture anyway.
          // Where it moved, the model's new answer is taken as it is, so nothing trails behind.
          const before = matte[i];
          const change = now - before;
          const size = change < 0 ? -change : change;
          if (size <= 0.35) {
            value = before + change * (0.3 + size * 2);
          }
        }
        const bodyBlock = body !== undefined && body[i] > 0.15 ? 1 - clamp((body[i] - 0.15) / 0.3, 0, 1) : 1;
        value *= bodyBlock;
        matte[i] = value;

        const isHair = now > 0.5;
        if (isHair) hairPixels++;
        const isFace = face !== undefined && face[i] > 0.5;
        if (isFace) facePixels++;
        if (isHair || isFace) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    this.hasMatte = true;
    this.matteStale = true;

    // This mask belongs to the picture now going on screen (the camera is shown one frame
    // late and the model's answer read one frame late, see CAMERA_DELAY), so it is drawn as it is
    for (let i = 0; i < MASK_PIXELS; i++) bytes[i] = (matte[i] * 255 + 0.5) | 0;
    this.maskRoi = this.roi;

    this.rawBytes.set(bytes);
    this.dropStrayBlobs(bytes);
    this.updateFace(face);
    if (face) this.updateSkinBright(crop ?? this.roiCtx.getImageData(0, 0, MASK, MASK).data);
    this.applySkin(bytes);

    const pixelsPerMaskPixel = (this.roi.size / MASK) ** 2;
    const hairShare = (hairPixels * pixelsPerMaskPixel) / (source.width * source.height);

    if (measure) {
      this.measure(source, face, body, !steady, crop);
      this.report(hairShare > 0.004, steady);
    }
    // The camera's crop follows the head on every frame, not only measuring ones: at every
    // other frame it fell behind a quickly moving head, and the hair outside it went uncoloured
    if (measure || steady) this.trackHead(source, x0, y0, x1, y1, hairPixels, face ? facePixels : -1, steady);
  }

  /**
   * Moves the last mask (this.matte) along with the head: by how far the middle of the hair
   * moved and how much its spread grew or shrank between it and the model's new answer.
   * Returns true when the new answer looks like a misfire and the moved last mask should be
   * shown instead (see HOLD_SHRINK).
   */
  private followHead(hair: Float32Array): boolean {
    const matte = this.matte;
    let wNow = 0;
    let xNow = 0;
    let yNow = 0;
    let qNow = 0;
    let wPrev = 0;
    let xPrev = 0;
    let yPrev = 0;
    let qPrev = 0;
    for (let y = 0, i = 0; y < MASK; y++) {
      for (let x = 0; x < MASK; x++, i++) {
        if (hair[i] > 0.5) {
          wNow++;
          xNow += x;
          yNow += y;
          qNow += x * x + y * y;
        }
        if (matte[i] > 0.5) {
          wPrev++;
          xPrev += x;
          yPrev += y;
          qPrev += x * x + y * y;
        }
      }
    }
    // Hair area in picture pixels, so a crop change doesn't read as the hair shrinking
    const unit = (this.roi.size / MASK) ** 2;
    const areaNow = wNow * unit;
    const average = this.hairAreaAverage;
    const jump = average > 0 && (areaNow < average * HOLD_SHRINK || areaNow > average * HOLD_GROW);
    const misfire = jump && this.heldFrames < HOLD_FRAMES && this.movedShare < HOLD_MAX_MOVED;
    if (misfire) {
      this.heldFrames++;
      return true;
    }
    this.heldFrames = 0;
    // A jump that is not held (it outlasted the hold, or the picture is moving) is real: the
    // hair's size starts afresh from it. Easing toward it instead made the next frames count
    // as misfires again, holding a stale mask (or none) for many frames
    this.hairAreaAverage = average > 0 && !jump ? average + (areaNow - average) * 0.2 : areaNow;
    if (wNow < 40 || wPrev < 40) return false;

    xNow /= wNow;
    yNow /= wNow;
    xPrev /= wPrev;
    yPrev /= wPrev;
    // Spread: mean squared distance from the middle
    const spreadNow = qNow / wNow - xNow * xNow - yNow * yNow;
    const spreadPrev = qPrev / wPrev - xPrev * xPrev - yPrev * yPrev;
    const scale = clamp(Math.sqrt(Math.max(spreadNow, 1) / Math.max(spreadPrev, 1)), 0.9, 1.12);
    if (Math.abs(xNow - xPrev) < 0.25 && Math.abs(yNow - yPrev) < 0.25 && Math.abs(scale - 1) < 0.01) return false;
    // Sample the last mask at prev + (p - now) / scale: recrop between two "crops" in mask pixels
    recrop(
      matte,
      this.matteScratch,
      MASK,
      { x: 0, y: 0, size: MASK },
      { x: xPrev - xNow / scale, y: yPrev - yNow / scale, size: MASK / scale },
      0
    );
    this.matte.set(this.matteScratch);
    return false;
  }

  /**
   * Which mask pixels the picture moved under since the model's last run (see MOVE_LEVEL), from
   * the crop the model saw. Null the first time, when there is nothing to compare with.
   */
  private markMoved(crop: Uint8ClampedArray): Uint8Array | null {
    const luma = this.cropLuma;
    for (let y = 0, j = 0; y < MOVE_SIDE; y++) {
      for (let x = 0; x < MOVE_SIDE; x++, j++) {
        const i = (y * 2 * MASK + x * 2) * 4;
        luma[j] = (crop[i] * 77 + crop[i + 1] * 150 + crop[i + 2] * 29) >> 8;
      }
    }
    const had = this.prevCropRoi;
    let result: Uint8Array | null = null;
    if (had) {
      let prev = this.prevCropLuma;
      if (!sameRoi(had, this.roi)) {
        // The crop moved: compare like with like (anything new at the edge counts as moving)
        recrop(prev, this.cropScratch, MOVE_SIDE, had, this.roi, -1000);
        prev = this.cropScratch;
      }
      const moved = this.moved;
      const limit = MOVE_LEVEL * 9;
      // The change, summed over each pixel's 3x3 neighbourhood: along rows, then down columns
      const change = this.cropChange;
      const rows = this.cropRows;
      const side = MOVE_SIDE;
      for (let i = 0; i < MOVE_PIXELS; i++) {
        const d = luma[i] - prev[i];
        change[i] = d < 0 ? -d : d;
      }
      for (let y = 0; y < side; y++) {
        const row = y * side;
        for (let x = 0; x < side; x++) {
          rows[row + x] = change[row + (x > 0 ? x - 1 : 0)] + change[row + x] + change[row + (x < side - 1 ? x + 1 : x)];
        }
      }
      for (let y = 0; y < side; y++) {
        const up = (y > 0 ? y - 1 : 0) * side;
        const row = y * side;
        const down = (y < side - 1 ? y + 1 : y) * side;
        for (let x = 0; x < side; x++) moved[row + x] = rows[up + x] + rows[row + x] + rows[down + x] > limit ? 255 : 0;
      }
      growMask(moved, this.movedScratch, MOVE_GROW, MOVE_SIDE);
      result = moved;
      let count = 0;
      for (let i = 0; i < MOVE_PIXELS; i++) if (moved[i]) count++;
      this.movedShare = count / MOVE_PIXELS;
    } else {
      this.movedShare = 1;
    }
    this.prevCropLuma.set(luma);
    this.prevCropRoi = this.roi;
    return result;
  }

  /**
   * Removes patches of "hair" that aren't joined to the head of hair: a dark coat collar,
   * a picture on the wall, a shadow. Anything much smaller than the largest connected
   * area is cleared from the mask that is drawn.
   */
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
    const largest = Math.max(...sizes);
    const smallest = largest * 0.15;
    for (let i = 0; i < MASK_PIXELS; i++) {
      if (labels[i] && sizes[labels[i]] < smallest) bytes[i] = 0;
    }
  }

  /** Redoes the drawn mask from the model's answer after the rules for it changed (a new shade). */
  private finishMask() {
    const bytes = this.maskBytes;
    bytes.set(this.rawBytes);
    this.dropStrayBlobs(bytes);
    this.applySkin(bytes);
    this.matteStale = true;
  }

  /**
   * Keeps the drawn mask off face skin: wherever the model is surer of face skin (its face
   * mask shrunk by about 3 px) than of hair, the hair mask is held to 1 − that certainty.
   * Hair lying on the forehead, which the model marks as hair, keeps its colour.
   * This part keeps the shrunk face mask; applySkin uses it.
   */
  private updateFace(face: Float32Array | undefined) {
    // The face mask arrives every other frame.
    if (face) {
      const keep = this.faceMask;
      for (let i = 0; i < MASK_PIXELS; i++) keep[i] = (face[i] > 0 ? Math.min(face[i], 1) : 0) * 255;
      const unit = this.roi.size / MASK; // camera pixels per mask pixel
      minFilter(keep, this.faceScratch, Math.max(1, Math.round(3 / unit)));
      this.faceRoi = this.roi;
      this.hasFace = true;
      this.faceStale = true;
    }
  }

  /**
   * See skinBright. With the head bowed the model takes the top of the head for a face and
   * marks dark hair there as face skin; the veto below then cut holes in the colour. A pixel far
   * darker than the wearer's skin (under about half as bright) is not skin, whatever the model says.
   */
  private updateSkinBright(crop: Uint8ClampedArray) {
    const out = this.skinBright;
    if (!this.hasSkin) {
      out.fill(255);
      return;
    }
    // Share of hair around each pixel (a box SKIN_AROUND mask pixels each way). Only a dark
    // pixel with hair over much of its surroundings is exempt: an eyebrow is dark too, but sits
    // in the face, and the veto must still keep colour off it
    const around = this.hairAround;
    const rows = this.hairAroundRows;
    const matte = this.matte;
    const r = SKIN_AROUND;
    for (let y = 0; y < MASK; y++) {
      const row = y * MASK;
      let sum = 0;
      for (let x = -r; x <= r; x++) sum += matte[row + clamp(x, 0, MASK - 1)];
      for (let x = 0; x < MASK; x++) {
        rows[row + x] = sum;
        sum += matte[row + Math.min(x + r + 1, MASK - 1)] - matte[row + Math.max(x - r, 0)];
      }
    }
    const area = (2 * r + 1) * (2 * r + 1);
    for (let x = 0; x < MASK; x++) {
      let sum = 0;
      for (let y = -r; y <= r; y++) sum += rows[clamp(y, 0, MASK - 1) * MASK + x];
      for (let y = 0; y < MASK; y++) {
        around[y * MASK + x] = sum / area;
        sum += rows[Math.min(y + r + 1, MASK - 1) * MASK + x] - rows[Math.max(y - r, 0) * MASK + x];
      }
    }
    const skinLevel = Math.max(this.skin[0] * 0.299 + this.skin[1] * 0.587 + this.skin[2] * 0.114, 0.02) * 255;
    // Eased over frames, and brightness judged over 3x3 pixels: pixels along the hairline sit
    // near the threshold, and camera grain flipped them between vetoed and not (a jittering edge)
    const sameCrop = sameRoi(this.skinBrightRoi, this.roi);
    this.skinBrightRoi = this.roi;
    // (The row sums above are done with: their array now holds each pixel's brightness)
    const luma = rows;
    for (let j = 0; j < MASK_PIXELS; j++) luma[j] = (crop[j * 4] * 77 + crop[j * 4 + 1] * 150 + crop[j * 4 + 2] * 29) >> 8;
    for (let y = 0; y < MASK; y++) {
      const up = Math.max(y - 1, 0) * MASK;
      const row = y * MASK;
      const down = Math.min(y + 1, MASK - 1) * MASK;
      for (let x = 0; x < MASK; x++) {
        const l = Math.max(x - 1, 0);
        const r = Math.min(x + 1, MASK - 1);
        const level =
          (luma[up + l] + luma[up + x] + luma[up + r] + luma[row + l] + luma[row + x] + luma[row + r] +
            luma[down + l] + luma[down + x] + luma[down + r]) / 9;
        const i = row + x;
        const t = clamp((level / skinLevel - 0.42) / 0.18, 0, 1);
        const bright = t * t * (3 - 2 * t);
        const h = clamp((around[i] - 0.3) / 0.2, 0, 1);
        const inHair = h * h * (3 - 2 * h);
        const now = Math.max(bright, 1 - inHair) * 255;
        out[i] = Math.round(sameCrop ? out[i] + (now - out[i]) * 0.25 : now);
      }
    }
  }

  /** See updateFace: holds the hair mask to 1 − face-skin certainty where skin is surer. */
  private applySkin(bytes: Uint8Array) {
    if (!this.hasFace || !sameRoi(this.faceRoi, this.maskRoi)) return;
    const skin = this.faceMask;
    const bright = this.skinBright;
    if (this.lightMode) {
      for (let i = 0; i < MASK_PIXELS; i++) {
        const before = bytes[i];
        const t = clamp((skin[i] - before - (SKIN_MARGIN - 12)) / 24, 0, 1);
        const veto = ((t * t * (3 - 2 * t)) * bright[i]) / 255;
        const capped = Math.min(before, 255 - skin[i]);
        bytes[i] = Math.round(before + (capped - before) * veto);
      }
      return;
    }
    for (let i = 0; i < MASK_PIXELS; i++) {
      if (skin[i] > bytes[i] && bright[i] > 127) bytes[i] = Math.min(bytes[i], 255 - skin[i]);
    }
  }

  /** Measures the wearer's hair (brightness, grey zones), their skin tone, and the scene's light. */
  private measure(
    source: Source,
    face: Float32Array | undefined,
    body: Float32Array | undefined,
    instant: boolean,
    crop: Uint8ClampedArray | null = null
  ) {
    const { x0, y0, x1, y1 } = this.filled;
    if (x1 - x0 < 8 || y1 - y0 < 8) return;

    const pixels = crop ?? this.roiCtx.getImageData(0, 0, MASK, MASK).data;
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
    let hairlineLookalikes = 0;
    const hairlineFrom = this.hairlineLevels()[1];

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
            if (brightness > Math.min(0.71, hairlineFrom) && brightness < 1.9) {
              const own = Math.max(level, 5);
              const dr = r / own - (skinWas[0] * 255) / skinWasLevel;
              const dg = g / own - (skinWas[1] * 255) / skinWasLevel;
              const db = b / own - (skinWas[2] * 255) / skinWasLevel;
              if (dr * dr + dg * dg + db * db < 0.03) {
                if (brightness > 0.71) lookalikes++;
                if (brightness > hairlineFrom) hairlineLookalikes++;
              }
            }
          }
        } else if (face !== undefined && face[i] > 0.8 && (!this.hasSkin || level > skinWasLevel * 0.5)) {
          // (Not pixels under half as bright as the skin measured so far: with the head bowed the
          // model takes the top of the head for a face, and its dark hair would become "the skin",
          // after which the colour rules treat the hair as skin)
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
      const hairLHist = this.hairLHist.fill(0);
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
          const lightness = oklabLightness(r, g, b);
          sumL += m * lightness;
          sumWeight += m;
          if (m <= 0.7) continue;
          hairLHist[Math.min(255, (lightness * 255 + 0.5) | 0)] += m;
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
      quantiles(hairLHist, hairWeight, STOP_QUANTILES, this.measuredL);
      for (let i = 0; i < this.hairTones.length; i++) {
        this.hairTones[i] += (this.measured[i] - this.hairTones[i]) * settle;
        this.hairL[i] += (this.measuredL[i] - this.hairL[i]) * settle;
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
      this.hairlineLookalike += (hairlineLookalikes / hairCount - this.hairlineLookalike) * (instant ? 1 : 0.04);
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

  /**
   * Grey regrowth shows up as a zone of hair that is brighter than the wearer's
   * pigmented hair and either more washed-out (grey in brown or blonde hair) or
   * far brighter than lighting alone would make it (grey in black hair, which
   * has no colour to wash out). Left alone it would simply be painted as
   * highlights and stay visibly lighter, which is not what a grey coverage
   * colour does. Each such zone gets a tone-down factor that brings it most of
   * the way to the brightness of the rest of the hair. Zones that are only a
   * little brighter and still colourful (plain lighting) are barely changed.
   */
  private findGreyZones(pigmentedLevel: number, instant: boolean) {
    // Blur each sum across neighbouring cells (twice) so the factor changes smoothly over the head
    const blurred = (values: Float32Array): Float32Array => {
      let from = values;
      let to: Float32Array = this.zoneScratch;
      for (let pass = 0; pass < 2; pass++) {
        for (let y = 0, i = 0; y < ZONES; y++) {
          for (let x = 0; x < ZONES; x++, i++) {
            let sum = 0;
            for (let dy = -1; dy <= 1; dy++) {
              const yy = y + dy;
              if (yy < 0 || yy >= ZONES) continue;
              for (let dx = -1; dx <= 1; dx++) {
                const xx = x + dx;
                if (xx >= 0 && xx < ZONES) sum += from[yy * ZONES + xx];
              }
            }
            to[i] = sum;
          }
        }
        const swap = from;
        from = to;
        to = swap;
      }
      // After two passes the result is back in `values` itself
      return from;
    };
    const luma = blurred(this.zoneLuma);
    const chroma = blurred(this.zoneChroma);
    const weight = blurred(this.zoneWeight);

    // How colourful the wearer's pigmented hair is, judged from their darker zones
    let chromaSum = 0;
    let chromaWeight = 0;
    for (let i = 0; i < ZONE_CELLS; i++) {
      if (weight[i] > 0 && luma[i] <= pigmentedLevel * 1.25 * weight[i]) {
        chromaSum += chroma[i];
        chromaWeight += weight[i];
      }
    }
    const baseChroma = chromaWeight > 0 ? chromaSum / chromaWeight : 0;

    const ease = instant ? 1 : 0.2;
    for (let i = 0; i < ZONE_CELLS; i++) {
      let gain = 1;
      if (weight[i] > 0.001 && pigmentedLevel > 1) {
        const brighter = luma[i] / weight[i] / pigmentedLevel;
        if (brighter > 1) {
          // Evidence of grey: washed-out colour (only meaningful when the wearer's hair has colour)...
          let grey = 0;
          if (baseChroma > 0.08) {
            const t = clamp((0.8 - chroma[i] / weight[i] / baseChroma) / 0.35, 0, 1);
            grey = t * t * (3 - 2 * t);
          }
          // ...or a jump in brightness too big to be lighting
          const jump = clamp((brighter - 2.2) / 1.8, 0, 1);
          grey = Math.max(grey, jump * jump * (3 - 2 * jump));
          // Grey in dark hair is several times brighter than the hair around it, and is pulled almost all the way down
          const stark = clamp((brighter - 3) / 2, 0, 1);
          gain = Math.pow(brighter, -(0.25 + 0.45 * grey + 0.15 * stark * stark * (3 - 2 * stark)));
        }
      }
      const value = this.zoneGain[i] + (gain - this.zoneGain[i]) * ease;
      this.zoneGain[i] = value;
      this.zoneBytes[i] = (value * 255 + 0.5) | 0;
    }
    this.zoneRoi = this.roi;
    this.zoneStale = true;
  }

  /** Tells the UI when hair goes missing or the light is poor, without flickering between states. */
  private report(hairVisible: boolean, steady: boolean) {
    const votes = this.infoVotes;
    votes.noHair = steady ? clamp(votes.noHair + (hairVisible ? -2 : 1), 0, 30) : hairVisible ? 0 : 30;
    // The level is reported in whole steps, and only changes once the estimate is clearly past the halfway point
    let hairLevel = this.info.hairLevel;
    if (this.hairLevel !== null && (hairLevel === null || Math.abs(this.hairLevel - hairLevel) > 0.7)) {
      hairLevel = Math.round(this.hairLevel);
    }
    const next: TryOnFrameInfo = {
      hairVisible: this.info.hairVisible ? votes.noHair < 24 : votes.noHair < 8,
      lowLight: steady ? (this.info.lowLight ? votes.lowLight > 3 : votes.lowLight > 9) : votes.lowLight > 0,
      hairLevel,
    };
    if (
      next.hairVisible !== this.info.hairVisible ||
      next.lowLight !== this.info.lowLight ||
      next.hairLevel !== this.info.hairLevel
    ) {
      this.info = next;
      this.onInfo?.(next);
    }
  }

  /**
   * Keeps the crop centred on the head. The model answers slightly differently for every
   * crop, so each move shows as a small jump in the mask; the crop is therefore generous
   * and moves only when the head has clearly left its middle or changed size.
   */
  private trackHead(
    source: Source,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    hairPixels: number,
    facePixels: number,
    steady: boolean
  ) {
    const current = this.roi;
    const full = this.fullRoi(source);

    // "Hair" with no face anywhere in the crop is not a head: a dark patch on the wall the crop
    // was left on when the head moved off quickly. Coloured as the only hair in sight, it kept the
    // crop on it for good, and the colour never came back to the real hair. After a moment of no
    // face, look at the whole picture again. (-1: no face mask this frame)
    if (facePixels >= 0 && current.size !== full.size) {
      this.facelessFrames = facePixels < FACE_MIN_PIXELS ? this.facelessFrames + 1 : 0;
      if (this.facelessFrames > 8) {
        this.facelessFrames = 0;
        this.headCentre = null;
        this.headVelocity = { x: 0, y: 0 };
        this.setRoi(full, steady);
        return;
      }
    }

    if (hairPixels < 40 || x1 < x0) {
      // Lost the head: after a moment, look at the whole picture again
      if (++this.lostFrames > 6 && current.size !== full.size) this.setRoi(full, steady);
      this.headCentre = null;
      return;
    }
    this.lostFrames = 0;

    const unit = current.size / MASK;
    const left = current.x + x0 * unit;
    const top = current.y + y0 * unit;
    const right = current.x + (x1 + 1) * unit;
    const bottom = current.y + (y1 + 1) * unit;
    let centreX = (left + right) / 2;
    let centreY = (top + bottom) / 2;
    const size = clamp(
      Math.max(right - left, bottom - top) * 1.55,
      Math.min(source.width, source.height) * 0.3,
      Math.max(source.width, source.height)
    );

    // A moving head: the crop is placed where the head will be when it is next used (the
    // model's answer is read a frame late), so the hair doesn't run out of it and lose its colour
    // Hair running off the crop (or close to it) while there is more picture beyond it
    const margin = 12;
    const cutOff =
      (x0 < margin && current.x > 0.5) ||
      (y0 < margin && current.y > 0.5) ||
      (x1 > MASK - 1 - margin && current.x + current.size < source.width - 0.5) ||
      (y1 > MASK - 1 - margin && current.y + current.size < source.height - 0.5);
    // The head cut off by the crop or by the picture's own edge (a face close to the camera):
    // the box around it then says little about where its middle is
    const clipped =
      cutOff ||
      left < unit * 2 ||
      top < unit * 2 ||
      right > source.width - unit * 2 ||
      bottom > source.height - unit * 2;

    if (steady) {
      const last = this.headCentre;
      if (last && !clipped) {
        this.headVelocity.x = this.headVelocity.x * 0.5 + (centreX - last.x) * 0.5;
        this.headVelocity.y = this.headVelocity.y * 0.5 + (centreY - last.y) * 0.5;
      } else {
        // (A clipped box's middle jumps as hair goes in and out of view; read as movement it
        // flung the crop off the head)
        this.headVelocity = { x: 0, y: 0 };
      }
      this.headCentre = { x: centreX, y: centreY };
      // (Small, slow movement isn't led: it would only nudge the crop, and each move shows as a
      // small jump in the mask. Never more than a small step, so a misreading can't throw the
      // crop off the head)
      const speed = Math.hypot(this.headVelocity.x, this.headVelocity.y);
      if (speed > current.size * 0.01) {
        const lead = Math.min(HEAD_LEAD * speed, current.size * 0.12) / speed;
        centreX += this.headVelocity.x * lead;
        centreY += this.headVelocity.y * lead;
      }
    }

    const drift = Math.max(
      Math.abs(centreX - (current.x + current.size / 2)),
      Math.abs(centreY - (current.y + current.size / 2))
    );
    const zoom = size / current.size;

    if (cutOff || drift > current.size * 0.13 || zoom < 0.74 || zoom > 1.28) {
      this.setRoi({ x: centreX - size / 2, y: centreY - size / 2, size }, steady);
    }
  }

  private setRoi(next: Roi, keepHistory: boolean) {
    const previous = this.roi;
    this.roi = next;
    if (!keepHistory || !this.hasMatte) return;

    // Carry the steadied mask over to the new crop so the next frame can still blend with it
    recrop(this.matte, this.matteScratch, MASK, previous, next, 0);
    [this.matte, this.matteScratch] = [this.matteScratch, this.matte];

    // ...and the grey zones, which would otherwise sit over the wrong part of the head
    // until they had been measured afresh
    recrop(this.zoneGain, this.zoneGainScratch, ZONES, this.zoneRoi, next, 1);
    [this.zoneGain, this.zoneGainScratch] = [this.zoneGainScratch, this.zoneGain];
    for (let i = 0; i < ZONE_CELLS; i++) this.zoneBytes[i] = (this.zoneGain[i] * 255 + 0.5) | 0;
    this.zoneRoi = next;
    this.zoneStale = true;
  }

  // --------------------------------------------------------------- drawing

  /** Copies the picture to the GPU, with smaller copies (mipmaps) that give cheap blurs. */
  private uploadFrame(source: Source) {
    const gl = this.gl;
    if (!gl || gl.isContextLost()) return;
    // The other picture becomes "the previous frame", which movement is judged against
    this.frameIndex = (this.frameIndex + 1) % this.frameTexes.length;
    this.framesLoaded++;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexes[this.frameIndex]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source.element);
    gl.generateMipmap(gl.TEXTURE_2D);
    this.frameStale = false;
  }

  private syncCanvasSize() {
    const canvas = this.canvas;
    const cssWidth = canvas.clientWidth;
    const cssHeight = canvas.clientHeight;
    if (!cssWidth || !cssHeight) return;
    const density = Math.min(window.devicePixelRatio || 1, 2, CANVAS_MAX / Math.max(cssWidth, cssHeight));
    const width = Math.max(1, Math.round(cssWidth * density));
    const height = Math.max(1, Math.round(cssHeight * density));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
  }

  private updateLut(gl: WebGL2RenderingContext) {
    if (this.lutStale && this.profile) {
      const { denoise } = buildToneLut(
        this.profile,
        {
          hair: this.hairTones,
          exposure: this.exposure,
          tint: this.tint,
          hairL: this.hairL,
          lightLift: this.tuning.lightLift,
        },
        this.lutTarget
      );
      this.denoise = denoise;
      this.lutStale = false;
      this.lutSettled = false;
    }
    if (this.lutSettled) return;

    const ease = this.lutSnap ? 1 : 0.3;
    this.lutSnap = false;
    let furthest = 0;
    for (let i = 0; i < this.lutCurrent.length; i++) {
      const gap = this.lutTarget[i] - this.lutCurrent[i];
      const value = this.lutCurrent[i] + gap * ease;
      this.lutCurrent[i] = value;
      this.lutBytes[i] = (value * 255 + 0.5) | 0;
      if (gap > furthest) furthest = gap;
      else if (-gap > furthest) furthest = -gap;
    }
    this.lutSettled = furthest * (1 - ease) < 0.003;

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, LUT_SIZE, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.lutBytes);
  }

  /** Size of a working picture: the source's shape, with its longest side capped. */
  private fit(source: Source, longest: number): [number, number] {
    const shrink = Math.min(1, longest / Math.max(source.width, source.height));
    return [Math.max(2, Math.round(source.width * shrink)), Math.max(2, Math.round(source.height * shrink))];
  }

  private setRoiUniforms(gl: WebGL2RenderingContext, uniforms: Program["uniforms"], source: Source) {
    const roi = this.maskRoi;
    gl.uniform1i(uniforms.uMask, 1);
    gl.uniform4f(uniforms.uRoi, roi.x / source.width, roi.y / source.height, source.width / roi.size, source.height / roi.size);
  }

  /** The inputs of the coverage decision (see HAIR_COVER in hair-shaders.ts). */
  private setCoverUniforms(gl: WebGL2RenderingContext, uniforms: Program["uniforms"]) {
    gl.uniform2f(uniforms.uHairRange, this.hairRange[0], this.hairRange[1]);
    gl.uniform1f(uniforms.uThreshold, this.tuning.maskThreshold);
    gl.uniform1i(uniforms.uHairField, 5);
    gl.uniform1i(uniforms.uBackField, 6);
    // Skin is told from hair by colour only while almost none of the wearer's own hair
    // would be mistaken for it (fair or red hair can be skin-coloured; then the model decides alone)
    const trust = this.hasSkin ? 1 - clamp((this.skinLookalike - 0.01) / 0.03, 0, 1) : 0;
    gl.uniform4f(uniforms.uSkin, this.skin[0], this.skin[1], this.skin[2], trust);
    // Brightness (relative to skin) from which a skin-coloured pixel counts as skin. Light shades
    // start higher so dark hairline roots keep their colour while forehead skin stays protected.
    if (this.lightMode) gl.uniform2f(uniforms.uSkinVeto, 0.75, 0.9);
    else gl.uniform2f(uniforms.uSkinVeto, 0.62, 0.8);
  }

  /** Fallback pipeline: sharpen the model's mask onto the real hairline. */
  private drawMatte(gl: WebGL2RenderingContext, source: Source) {
    const [width, height] = this.fit(source, MATTE_MAX);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.matteTex);
    if (width !== this.matteWidth || height !== this.matteHeight) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, null);
      this.matteWidth = width;
      this.matteHeight = height;
    }
    // Unbind before rendering into it
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.matteFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.matteTex, 0);
    gl.viewport(0, 0, width, height);

    const { program, uniforms } = this.matteProgram!;
    const roi = this.maskRoi;
    gl.useProgram(program);
    gl.uniform1f(uniforms.uFlipY, 0);
    gl.uniform1i(uniforms.uFrame, 0);
    this.setRoiUniforms(gl, uniforms, source);
    gl.uniform2f(uniforms.uMaskTexel, roi.size / MASK / source.width, roi.size / MASK / source.height);
    gl.uniform1f(uniforms.uGuideLod, Math.max(0.5, Math.log2(roi.size / MASK) - 0.5));
    gl.uniform1f(uniforms.uColourFalloff, 60);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Smaller copies of the mask, so the next pass can read it at low resolution cleanly
    gl.bindTexture(gl.TEXTURE_2D, this.matteTex);
    gl.generateMipmap(gl.TEXTURE_2D);
  }

  /**
   * Precise pipeline: the guided filter. Works out, region by region, the rule that turns
   * the picture's colours into the model's mask (see MOMENTS and COEFFICIENTS).
   */
  private drawGuide(gl: WebGL2RenderingContext, source: Source) {
    const [width, height] = this.fit(source, GUIDE_MAX);
    const resized = width !== this.guideWidth || height !== this.guideHeight;
    const allocate = (texture: WebGLTexture) => {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
    };

    // Step 1: colour, mask and their products
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.momentsFbo);
    this.momentTexes.forEach((texture, index) => {
      gl.activeTexture(gl.TEXTURE9 + index);
      if (resized) {
        allocate(texture);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + index, gl.TEXTURE_2D, texture, 0);
      }
      // Not bound for reading while it is being drawn into
      gl.bindTexture(gl.TEXTURE_2D, null);
    });
    if (resized) {
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2, gl.COLOR_ATTACHMENT3]);
    }
    gl.viewport(0, 0, width, height);
    {
      const { program, uniforms } = this.momentsProgram!;
      gl.useProgram(program);
      gl.uniform1f(uniforms.uFlipY, 0);
      gl.uniform1i(uniforms.uFrame, 0);
      this.setRoiUniforms(gl, uniforms, source);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    // The mipmaps are the blur: each level averages a wider window
    this.momentTexes.forEach((texture, index) => {
      gl.activeTexture(gl.TEXTURE9 + index);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.generateMipmap(gl.TEXTURE_2D);
    });

    // Step 2: the rule per window
    gl.activeTexture(gl.TEXTURE3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fitFbo);
    if (resized) {
      allocate(this.fitTex!);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fitTex, 0);
      this.guideWidth = width;
      this.guideHeight = height;
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    {
      const { program, uniforms } = this.coefficientsProgram!;
      gl.useProgram(program);
      gl.uniform1f(uniforms.uFlipY, 0);
      gl.uniform1i(uniforms.uMomentA, 9);
      gl.uniform1i(uniforms.uMomentB, 10);
      gl.uniform1i(uniforms.uMomentC, 11);
      gl.uniform1i(uniforms.uMomentD, 12);
      // A window reaching the tuning's radius (in camera pixels) each way; mipmap level k
      // averages about 2^k working pixels each way. uEpsilon is how much colour difference
      // it takes before the mask starts following the picture.
      const radius = (this.tuning.guidedRadius * width) / source.width;
      gl.uniform1f(uniforms.uWindowLod, clamp(Math.log2(Math.max(radius, 1)), 0, 4));
      gl.uniform1f(uniforms.uEpsilon, 0.001);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.bindTexture(gl.TEXTURE_2D, this.fitTex);
    gl.generateMipmap(gl.TEXTURE_2D);
  }

  /** The colour of the hair and of its surroundings, region by region (see FIELDS_FRAGMENT). */
  private drawFields(gl: WebGL2RenderingContext, source: Source) {
    const [width, height] = this.fit(source, FIELDS_MAX);
    const fields = [this.hairFieldTex, this.backFieldTex];

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fieldsFbo);
    if (width !== this.fieldsWidth || height !== this.fieldsHeight) {
      fields.forEach((field, index) => {
        gl.activeTexture(gl.TEXTURE5 + index);
        gl.bindTexture(gl.TEXTURE_2D, field);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + index, gl.TEXTURE_2D, field, 0);
      });
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      this.fieldsWidth = width;
      this.fieldsHeight = height;
    }
    // Neither picture may be bound for reading while it is being drawn into
    fields.forEach((_, index) => {
      gl.activeTexture(gl.TEXTURE5 + index);
      gl.bindTexture(gl.TEXTURE_2D, null);
    });

    gl.viewport(0, 0, width, height);
    const { program, uniforms } = this.fieldsProgram;
    gl.useProgram(program);
    gl.uniform1f(uniforms.uFlipY, 0);
    gl.uniform1i(uniforms.uFrame, 0);
    // "Certainly hair" and "certainly not" are judged from the model's mask: the fallback's
    // sharpened copy, or the copy the guided filter keeps alongside the picture's colours
    if (this.precise) {
      gl.uniform1i(uniforms.uMatte, 9);
      gl.uniform4f(uniforms.uPick, 0, 0, 0, 1);
    } else {
      gl.uniform1i(uniforms.uMatte, 3);
      gl.uniform4f(uniforms.uPick, 1, 0, 0, 0);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // The mipmaps are the blur: each level averages a wider area
    fields.forEach((field, index) => {
      gl.activeTexture(gl.TEXTURE5 + index);
      gl.bindTexture(gl.TEXTURE_2D, field);
      gl.generateMipmap(gl.TEXTURE_2D);
    });
  }

  /**
   * Precise pipeline: the strand-level mask and the coverage decision for this frame,
   * blended with the last frame's wherever the picture hasn't moved (see STEADY_FRAGMENT).
   */
  private drawSteady(gl: WebGL2RenderingContext, source: Source) {
    const [width, height] = this.fit(source, STEADY_MAX);
    if (width !== this.steadyWidth || height !== this.steadyHeight) {
      gl.activeTexture(gl.TEXTURE8);
      for (const texture of this.steadyTexes) {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
      }
      this.steadyWidth = width;
      this.steadyHeight = height;
      this.steadyFresh = true;
    }

    const next = 1 - this.steadyIndex;
    gl.activeTexture(gl.TEXTURE8);
    gl.bindTexture(gl.TEXTURE_2D, this.steadyTexes[this.steadyIndex]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.steadyFbos[next]);
    gl.viewport(0, 0, width, height);

    const { program, uniforms } = this.steadyProgram!;
    gl.useProgram(program);
    gl.uniform1f(uniforms.uFlipY, 0);
    gl.uniform1i(uniforms.uFrame, 0);
    gl.uniform1i(uniforms.uPrevFrame, 7);
    gl.uniform1i(uniforms.uFit, 3);
    gl.uniform1i(uniforms.uMomentA, 9);
    gl.uniform1i(uniforms.uPrevSteady, 8);
    gl.uniform1f(uniforms.uFitLod, 1);
    // A photo, or the first camera frame, has nothing earlier to blend with
    gl.uniform1f(uniforms.uHold, this.steadyFresh || source.kind !== "camera" ? 0 : STEADY_HOLD);
    this.setCoverUniforms(gl, uniforms);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    this.steadyIndex = next;
    this.steadyFresh = false;
  }

  private draw(animate: boolean) {
    const gl = this.gl;
    const source = this.source;
    if (!gl || !source || gl.isContextLost()) return;

    if (animate) this.syncCanvasSize();
    const canvas = this.canvas;

    gl.bindVertexArray(this.vao);

    if (this.frameStale) this.uploadFrame(source);
    // The camera is shown CAMERA_DELAY frames late (a photo never is), and so is the
    // "previous frame" that movement is judged against
    const count = this.frameTexes.length;
    const late = source.kind === "camera" ? Math.min(CAMERA_DELAY, Math.max(0, this.framesLoaded - 1)) : 0;
    const shownIndex = (this.frameIndex + count - late) % count;
    const pictureNow = this.frameTexes[shownIndex];
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, pictureNow);
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(
      gl.TEXTURE_2D,
      this.framesLoaded > late + 1 ? this.frameTexes[(shownIndex + count - 1) % count] : pictureNow
    );

    if (this.matteStale && this.hasMatte) {
      this.matteStale = false;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, MASK, MASK, 0, gl.RED, gl.UNSIGNED_BYTE, this.maskBytes);

      if (this.precise) this.drawGuide(gl, source);
      else this.drawMatte(gl, source);
      this.drawFields(gl, source);
      if (this.precise) this.drawSteady(gl, source);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    this.updateLut(gl);
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, this.zoneTex);
    if (this.zoneStale) {
      this.zoneStale = false;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, ZONES, ZONES, 0, gl.RED, gl.UNSIGNED_BYTE, this.zoneBytes);
    }
    gl.activeTexture(gl.TEXTURE12);
    gl.bindTexture(gl.TEXTURE_2D, this.faceTex);
    if (this.faceStale) {
      this.faceStale = false;
      if (this.hasFace) gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, MASK, MASK, 0, gl.RED, gl.UNSIGNED_BYTE, this.faceMask);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array(1));
    }
    if (animate) this.strength += (1 - this.strength) * 0.16;
    const wearing = this.profile !== null && this.hasMatte;

    // Final pass: recolour and composite
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.precise ? this.fitTex : this.matteTex);
    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, this.hairFieldTex);
    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D, this.backFieldTex);
    gl.activeTexture(gl.TEXTURE8);
    // (The fallback has no steadied mask; its sampler still needs something to point at)
    gl.bindTexture(gl.TEXTURE_2D, this.precise ? this.steadyTexes[this.steadyIndex] : pictureNow);

    const { program, uniforms } = this.compositeProgram;
    gl.useProgram(program);
    gl.uniform1f(uniforms.uFlipY, 1);
    gl.uniform1i(uniforms.uFrame, 0);
    gl.uniform1i(uniforms.uLut, 2);
    gl.uniform1i(uniforms.uMatte, 3);
    gl.uniform1i(uniforms.uSteady, 8);
    gl.uniform1i(uniforms.uPrecise, this.precise ? 1 : 0);
    this.setCoverUniforms(gl, uniforms);

    // The camera fills the canvas (cropping the overflow); a photo is shown whole
    const canvasAspect = canvas.width / canvas.height;
    const sourceAspect = source.width / source.height;
    const wider = canvasAspect > sourceAspect;
    const fill = source.kind === "camera";
    const ratio = wider ? sourceAspect / canvasAspect : canvasAspect / sourceAspect;
    if (wider === fill) gl.uniform2f(uniforms.uScale, 1, fill ? ratio : 1 / ratio);
    else gl.uniform2f(uniforms.uScale, fill ? ratio : 1 / ratio, 1);

    gl.uniform1f(uniforms.uMirror, source.mirror ? 1 : 0);
    gl.uniform1f(uniforms.uSplit, this.split);
    gl.uniform1f(uniforms.uStrength, wearing ? this.strength : 0);
    gl.uniform1f(uniforms.uDenoise, this.denoise);
    gl.uniform1i(uniforms.uGloss, this.profile?.kind === "gloss" ? 1 : 0);
    gl.uniform1f(uniforms.uEdgeCap, this.hairTones[4]);
    gl.uniform1i(uniforms.uZone, 4);
    const zones = this.zoneRoi;
    gl.uniform4f(
      uniforms.uZoneRoi,
      zones.x / source.width,
      zones.y / source.height,
      source.width / zones.size,
      source.height / zones.size
    );
    gl.uniform3f(uniforms.uBackdrop, BACKDROP[0], BACKDROP[1], BACKDROP[2]);
    gl.uniform1i(uniforms.uFace, 12);
    const face = this.faceRoi;
    gl.uniform4f(uniforms.uFaceRoi, face.x / source.width, face.y / source.height, source.width / face.size, source.height / face.size);
    this.setNaturalUniforms(gl, uniforms, source);
    gl.uniform1i(uniforms.uProbe, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (this.probe && this.probeReady && source.kind === "camera") this.drawProbe(gl, uniforms, source);
  }

  /** Test harness only: draws coverage and brightness of the whole picture and hands them over. */
  private drawProbe(gl: WebGL2RenderingContext, uniforms: Program["uniforms"], source: Source) {
    const [width, height] = this.fit(source, PROBE_MAX);
    if (!this.probeTex || width !== this.probeWidth || height !== this.probeHeight) {
      // Unit 13 is otherwise unused, so making the texture disturbs nothing bound for drawing
      gl.activeTexture(gl.TEXTURE13);
      this.probeTex ??= this.makeTexture(gl, gl.NEAREST);
      gl.bindTexture(gl.TEXTURE_2D, this.probeTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      this.probeFbo ??= this.makeFramebuffer(gl);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.probeFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.probeTex, 0);
      this.probeWidth = width;
      this.probeHeight = height;
      this.probeBytes = new Uint8Array(width * height * 4);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.probeFbo);
    gl.viewport(0, 0, width, height);
    gl.uniform1i(uniforms.uProbe, 1);
    gl.uniform2f(uniforms.uScale, 1, 1);
    gl.uniform1f(uniforms.uMirror, 0);
    gl.uniform1f(uniforms.uSplit, -1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, this.probeBytes);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.uniform1i(uniforms.uProbe, 0);
    this.probe?.({
      pixels: this.probeBytes,
      width,
      height,
      raw: this.probeRaw,
      roi: this.probeRoi,
      frameWidth: source.width,
      frameHeight: source.height,
    });
  }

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

  /**
   * Light shades, the hairline (see uHairline in hair-shaders.ts). Brightness relative to the wearer's
   * lit skin of: their hair (its median), and where a skin-coloured pixel starts and ends counting as
   * skin instead of hair: 12% and 42% of the way from their hair's brightness to their skin's. Skin
   * in the hair's shadow is far above that; hair, and roots thick enough to matter, below it.
   * Last: how far the rule can be trusted, 0 when their skin is hardly brighter than their hair, or
   * when much of their own hair has skin's colouring at that brightness (brown or fair hair in
   * warm light): then the mask decides alone, as before.
   */
  private hairlineLevels(): [hair: number, from: number, to: number, trust: number] {
    const skin = Math.max(this.skin[0] * 0.299 + this.skin[1] * 0.587 + this.skin[2] * 0.114, 0.02);
    const hair = Math.min(this.hairTones[3], skin);
    const span = skin - hair;
    const apart = clamp((span / skin - 0.15) / 0.2, 0, 1);
    const own = 1 - clamp((this.hairlineLookalike - 0.02) / 0.06, 0, 1);
    return [hair / skin, (hair + 0.12 * span) / skin, (hair + 0.42 * span) / skin + 1e-3, this.hasSkin ? apart * own : 0];
  }

  /** The inputs of the dye blend (see `natural` in hair-shaders.ts); Clear doesn't use it. */
  private setNaturalUniforms(gl: WebGL2RenderingContext, uniforms: Program["uniforms"], source: Source) {
    const profile = this.profile;
    const swatch = profile?.kind === "colour" && profile.natural === true ? profile.swatch : undefined;
    gl.uniform1i(uniforms.uNatural, swatch ? 1 : 0);
    if (!swatch) return;
    const tuning = this.tuning;

    gl.uniform1f(uniforms.uHairMeanL, this.hairMeanL);
    gl.uniform3f(uniforms.uTargetLCh, swatch.L, swatch.C, swatch.h);
    // No.7 and lighter have far further to go than No.1–6, so they move further toward their swatch,
    // the lighter the shade the further (No.7's swatch lightness is 0.65)
    const blonde = profile?.kind === "colour" && (profile.lighten ?? 0) > 0 && !this.lightMode;
    gl.uniform1f(uniforms.uLift, blonde ? clamp(tuning.blondeLift + 0.5 * (swatch.L - 0.65), tuning.lift, 0.75) : tuning.lift);
    gl.uniform4f(uniforms.uHairline, ...this.hairlineLevels());
    // (Lightened hair stays well below its swatch's lightness, and colour that follows lightness
    // down left it grey: these shades keep most of their swatch's colour instead)
    gl.uniform1f(uniforms.uChromaFloor, profile?.kind === "colour" && (profile.lighten ?? 0) > 0 && !this.lightMode ? Math.max(tuning.chromaFloor, 0.85) : tuning.chromaFloor);
    gl.uniform1f(uniforms.uLighten, profile?.kind === "colour" ? (profile.lighten ?? 0) : 0);
    // Light shades (No.7+): lightShade, with their own strength, detail and edge pull-back
    const light = this.lightMode;
    gl.uniform1i(uniforms.uLightShade, light ? 1 : 0);
    gl.uniform1f(uniforms.uMix, light ? tuning.lightStrength : tuning.strength);
    gl.uniform1f(uniforms.uLightDetail, tuning.lightDetail);
    gl.uniform1f(uniforms.uDetailBoost, profile?.kind === "colour" ? (profile.detail ?? 1) - 1 : 0);
    gl.uniform1f(uniforms.uEdgeCapL, this.hairL[4]);
    gl.uniform1f(uniforms.uLightDenoise, lightDenoise(this.hairL[3]));
    // ?oldLift comparison: No.7–9 by liftToShade instead
    const lift = profile?.kind === "colour" && profile.lift === true && profile.liftRgb ? profile.liftRgb : undefined;
    gl.uniform1f(uniforms.uPullBack, light ? tuning.lightPullBack : lift ? 0.25 : 0.75);
    gl.uniform1i(uniforms.uLiftShade, lift ? 1 : 0);
    if (lift) gl.uniform3f(uniforms.uShadeRgb, lift[0], lift[1], lift[2]);
    gl.uniform1f(uniforms.uHairMeanLin, this.hairMeanLin);
    gl.uniform1f(uniforms.uRelGain, this.relGain);
    gl.uniform1f(uniforms.uFeather, tuning.feather);
    gl.uniform2f(uniforms.uTexel, 1 / source.width, 1 / source.height);
  }
}
