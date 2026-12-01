"use client";

/**
 * Test grid for the hair try-on (development only, at /try-on-test). Renders every shade
 * shown in the try-on on the same fixed photos, so changes are compared like for like
 * instead of judged on a live camera. Under each picture, the greyscale check: inside the
 * recoloured hair, how far overall brightness moved, and whether the strand contrast
 * (texture) survived.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { canTryOnShade } from "./hair-try-on";
import { useCatalog } from "@/context/catalog-context";
import { HairTryOnEngine } from "@/lib/ar/hair-try-on-engine";
import { getHairShadeProfile, loadSwatchProfile } from "@/lib/ar/shade-profiles";
import { DEFAULT_TUNING, TUNING_SLIDERS, type TryOnTuning } from "@/lib/ar/tuning";
import { StabilityMeter, type StabilityReport } from "./try-on-stability";

const DEFAULT_PHOTOS = [
  { id: "dark-warm", label: "Dark hair, warm light", src: "/images/results/model_shade_2.jpg" },
  { id: "dark-daylight", label: "Dark hair, daylight", src: "/images/model-brunette.jpg" },
  { id: "greys", label: "Hair with greys", src: "/images/results/model_before_gray_roots.jpg" },
];

/**
 * Other photos and shades can be given in the address, for scripted checks:
 * ?photos=label|/url,label|/url  and  ?shades=shade-4,shade-7
 */
function fromAddress(search: string) {
  const params = new URLSearchParams(search);
  const photos = params.get("photos")
    ? params
        .get("photos")!
        .split(",")
        .map((entry, i) => {
          const [label, src] = entry.split("|");
          return { id: `photo-${i}`, label, src };
        })
    : DEFAULT_PHOTOS;
  const shades = params.get("shades")?.split(",") ?? null;
  // ?video=/url: play a recorded video as the camera instead, and measure stability (?perf: and timing)
  const video = params.get("video");
  const perf = params.has("perf");
  // ?rate=0.15: play the measured pass slower, so a slow machine still handles every frame
  const rate = Number(params.get("rate") ?? 1) || 1;
  return { photos, shades, video, perf, rate };
}

/** Time for a shade to fade in fully after it is set */
const SETTLE_MS = 1500;

interface Check {
  /** Mean OKLab lightness of the recoloured hair, before and after */
  lBefore: number;
  lAfter: number;
  /** Spread (standard deviation) of OKLab lightness, after ÷ before: 1 = texture kept */
  spread: number;
  /** Mean OKLab hue (degrees) and chroma of the hair, after */
  hue: number;
  chroma: number;
  /** Mean brightness change inside the recoloured hair, out of 255 */
  shift: number;
  /** Strand contrast after ÷ before (1 = texture unchanged; below 1 = flattened) */
  contrast: number;
  /** Brightness changes that aren't the overall shift, out of 255 (0 = texture unchanged) */
  textureError: number;
}

interface Cell {
  url: string;
  check?: Check;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function pixelsOf(blob: Blob, width: number): Promise<ImageData> {
  const bitmap = await createImageBitmap(blob);
  const height = Math.round((bitmap.height * width) / bitmap.width);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return ctx.getImageData(0, 0, width, height);
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
function oklab(r: number, g: number, b: number): [number, number, number] {
  const lr = toLinear(r / 255);
  const lg = toLinear(g / 255);
  const lb = toLinear(b / 255);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** The greyscale check: compares brightness where the try-on changed the picture. */
async function greyscaleCheck(original: Blob, recoloured: Blob): Promise<Check | undefined> {
  const [before, after] = await Promise.all([pixelsOf(original, 400), pixelsOf(recoloured, 400)]);
  const a = before.data;
  const b = after.data;
  const yBefore: number[] = [];
  const yAfter: number[] = [];
  const lBefore: number[] = [];
  const lAfter: number[] = [];
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < a.length; i += 4) {
    const changed = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    // JPEG noise stays under this; anything above is the try-on
    if (changed <= 4) continue;
    yBefore.push(a[i] * 0.299 + a[i + 1] * 0.587 + a[i + 2] * 0.114);
    yAfter.push(b[i] * 0.299 + b[i + 1] * 0.587 + b[i + 2] * 0.114);
    lBefore.push(oklab(a[i], a[i + 1], a[i + 2])[0]);
    const lab = oklab(b[i], b[i + 1], b[i + 2]);
    lAfter.push(lab[0]);
    sumA += lab[1];
    sumB += lab[2];
  }
  const n = yBefore.length;
  if (n < 100) return undefined;
  const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length;
  const meanBefore = mean(yBefore);
  const meanAfter = mean(yAfter);
  let varBefore = 0;
  let varAfter = 0;
  let error = 0;
  for (let i = 0; i < n; i++) {
    varBefore += (yBefore[i] - meanBefore) ** 2;
    varAfter += (yAfter[i] - meanAfter) ** 2;
    error += (yAfter[i] - meanAfter - (yBefore[i] - meanBefore)) ** 2;
  }
  const lMeanBefore = mean(lBefore);
  const lMeanAfter = mean(lAfter);
  const sd = (v: number[], m: number) => Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / v.length);
  return {
    lBefore: lMeanBefore,
    lAfter: lMeanAfter,
    spread: sd(lAfter, lMeanAfter) / Math.max(sd(lBefore, lMeanBefore), 1e-6),
    hue: (Math.atan2(sumB / n, sumA / n) * 180) / Math.PI,
    chroma: Math.hypot(sumA / n, sumB / n),
    shift: meanAfter - meanBefore,
    contrast: Math.sqrt(varAfter / Math.max(varBefore, 1e-6)),
    textureError: Math.sqrt(error / n),
  };
}

export function TryOnTestGrid() {
  const { shades: allShades } = useCatalog();
  // Read after mounting: the server has no address to read, and must render the same as the first client pass
  const search = useSyncExternalStore(
    () => () => {},
    () => window.location.search,
    () => null
  );
  const address = useMemo(() => (search === null ? null : fromAddress(search)), [search]);
  const PHOTOS = address?.photos ?? DEFAULT_PHOTOS;
  const only = address?.shades ?? null;
  const shades = allShades.filter((s) => canTryOnShade(s.id) && (!only || only.includes(s.id)));

  const hostRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const engineRef = useRef<HairTryOnEngine | null>(null);
  const runRef = useRef(0);

  const [tuning, setTuning] = useState<TryOnTuning>(DEFAULT_TUNING);
  const [cells, setCells] = useState<Record<string, Cell>>({});
  const [status, setStatus] = useState("Loading the try-on…");
  const [grey, setGrey] = useState(false);

  // Bumped each time an engine is made (development mode makes and drops one first)
  const [engineId, setEngineId] = useState(0);
  useEffect(() => {
    const host = hostRef.current;
    const video = videoRef.current;
    if (!host || !video) return;
    const engine = new HairTryOnEngine({ container: host, video, onError: (e) => setStatus(`Error: ${e.message}`) });
    engineRef.current = engine;
    setEngineId((id) => id + 1);
    return () => {
      runRef.current++; // stops a render in progress
      engine.destroy();
      engineRef.current = null;
    };
  }, []);

  const render = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine) return;
    const run = ++runRef.current;
    const current = () => run === runRef.current;
    setCells({});
    const results: Record<string, Check | undefined> = {};
    try {
      await engine.load();
      engine.setTuning(tuning);
      for (const photo of PHOTOS) {
        setStatus(`Rendering ${photo.label}…`);
        const file = await (await fetch(photo.src)).blob();
        if (!(await engine.showPhoto(file)) || !current()) return;
        engine.setShade(null);
        await wait(300);
        const original = await engine.capture();
        if (!current()) return;
        setCells((all) => ({ ...all, [`${photo.id}/original`]: { url: URL.createObjectURL(original) } }));

        for (const shade of shades) {
          engine.setShade((await loadSwatchProfile(shade)) ?? getHairShadeProfile(shade));
          await wait(SETTLE_MS);
          if (!current()) return;
          const recoloured = await engine.capture();
          const check = await greyscaleCheck(original, recoloured);
          if (!current()) return;
          results[`${photo.id}/${shade.id}`] = check;
          setCells((all) => ({ ...all, [`${photo.id}/${shade.id}`]: { url: URL.createObjectURL(recoloured), check } }));
        }
      }
      // For scripted checks
      (window as unknown as { tryOnResults?: unknown }).tryOnResults = results;
      setStatus("Done.");
    } catch (error) {
      if (current()) setStatus(`Error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, [shades, tuning, PHOTOS]);

  // Video mode: each shade (and the untouched picture) on the same recorded video
  type VideoRow = { id: string; name: string; report: StabilityReport; perf?: Record<string, number> };
  const [videoRows, setVideoRows] = useState<VideoRow[]>([]);
  const renderVideo = useCallback(async () => {
    const engine = engineRef.current;
    const video = videoRef.current;
    const url = address?.video;
    if (!engine || !video || !url) return;
    const run = ++runRef.current;
    const current = () => run === runRef.current;
    const results: Record<string, unknown> = {};
    const recordings: Record<string, string> = {};
    try {
      await engine.load();
      setVideoRows([]);
      engine.setTuning(tuning);
      const rows = [
        { id: "original", name: "Original", shade: null as (typeof shades)[number] | null },
        ...shades.map((shade) => ({ id: shade.id, name: shade.name, shade })),
      ];
      for (const row of rows) {
        setStatus(`Playing the video with ${row.name}…`);
        engine.setShade(row.shade ? ((await loadSwatchProfile(row.shade)) ?? getHairShadeProfile(row.shade)) : null);
        const meter = new StabilityMeter();
        engine.probe = (frame) => meter.add(frame);
        const canvas = hostRef.current?.querySelector("canvas");
        const recorder = canvas
          ? new MediaRecorder(canvas.captureStream(30), { mimeType: "video/webm;codecs=vp9", videoBitsPerSecond: 6_000_000 })
          : null;
        const chunks: Blob[] = [];
        if (recorder) recorder.ondataavailable = (event) => chunks.push(event.data);
        const ended = new Promise((resolve) => video.addEventListener("ended", resolve, { once: true }));
        if (!(await engine.playVideo(url, address.rate)) || !current()) return;
        recorder?.start(500);
        await ended;
        engine.probe = null;
        if (recorder) {
          await new Promise((resolve) => {
            recorder.onstop = resolve;
            recorder.stop();
          });
          recordings[row.id] = URL.createObjectURL(new Blob(chunks, { type: "video/webm" }));
        }
        let perf: Record<string, number> | undefined;
        if (address?.perf) {
          // Timing with the measuring switched off: averages of the engine's own read-out
          setStatus(`Timing ${row.name}…`);
          const done = new Promise((resolve) => video.addEventListener("ended", resolve, { once: true }));
          if (!(await engine.playVideo(url)) || !current()) return;
          const samples: (typeof engine.stats)[] = [];
          const timer = window.setInterval(() => samples.push(engine.stats), 1000);
          await done;
          window.clearInterval(timer);
          const used = samples.slice(3);
          const mean = (key: "fps" | "modelMs" | "readMs" | "baseMs") =>
            used.reduce((sum, sample) => sum + sample[key], 0) / Math.max(used.length, 1);
          perf = { fps: mean("fps"), modelMs: mean("modelMs"), readMs: mean("readMs"), baseMs: mean("baseMs") };
        }
        const report = meter.report();
        results[row.id] = { ...report, perf };
        setVideoRows((all) => [...all, { id: row.id, name: row.name, report, perf }]);
      }
      engine.stopSource();
      // For scripted checks
      Object.assign(window, { tryOnVideoResults: results, tryOnVideoRecordings: recordings });
      setStatus("Done.");
    } catch (error) {
      if (current()) setStatus(`Error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, [address, shades, tuning]);

  // Render once for each new engine; afterwards, on request
  const rendered = useRef(0);
  useEffect(() => {
    if (engineId === 0 || !address || rendered.current === engineId || shades.length === 0) return;
    // Started on the next tick: the runs set state as they go
    const start = window.setTimeout(() => {
      rendered.current = engineId;
      void (address.video ? renderVideo() : render());
    });
    return () => window.clearTimeout(start);
  }, [engineId, address, render, renderVideo, shades.length]);

  const rows = [{ id: "original", name: "Original" }, ...shades.map((s) => ({ id: s.id, name: s.name }))];

  return (
    <main className="min-h-screen bg-white text-obsidian p-4 sm:p-6 font-mono text-xs">
      <h1 className="text-base font-bold uppercase tracking-wider">Try-on test grid</h1>
      <p className="mt-1 text-graphite">
        Every shade on the same photos. Under each: brightness shift, contrast (after ÷ before; 1.00 = texture kept,
        lower = flattened) and texture error (0 = unchanged), measured inside the recoloured hair.
      </p>

      <div className="mt-4 flex flex-wrap items-end gap-x-6 gap-y-3">
        {TUNING_SLIDERS.map(({ key, label, min, max, step }) => (
          <label key={key} className="w-44">
            <span className="flex justify-between text-graphite">
              <span>{label}</span>
              <span>{tuning[key]}</span>
            </span>
            <input
              type="range"
              min={min}
              max={max}
              step={step}
              value={tuning[key]}
              onChange={(event) => setTuning((t) => ({ ...t, [key]: Number(event.target.value) }))}
              className="w-full accent-obsidian"
            />
          </label>
        ))}
        <button type="button" onClick={() => void (address?.video ? renderVideo() : render())} className="h-9 px-4 rounded-lg bg-obsidian text-white font-bold uppercase cursor-pointer">
          Render
        </button>
        <button type="button" onClick={() => setTuning(DEFAULT_TUNING)} className="h-9 px-3 underline cursor-pointer">
          Reset
        </button>
        <label className="h-9 flex items-center gap-2 cursor-pointer">
          <input type="checkbox" checked={grey} onChange={(event) => setGrey(event.target.checked)} />
          Greyscale
        </label>
        <span data-testid="status" className="h-9 flex items-center text-graphite">
          {status}
        </span>
      </div>

      {address?.video && (
        <table className="mt-5 border-separate border-spacing-x-4">
          <thead>
            <tr className="text-left">
              <th>Shade</th>
              <th>frames (moving)</th>
              <th>jitter ×1000</th>
              <th>lag px (moving)</th>
              <th>offset px (still)</th>
              <th>missed %</th>
              <th>leak % (mean)</th>
              <th>fps / model / read / rest ms</th>
            </tr>
          </thead>
          <tbody>
            {videoRows.map(({ id, name, report: r, perf }) => (
              <tr key={id}>
                <td>{name}</td>
                <td>
                  {r.frames} ({r.movingFrames})
                </td>
                <td>{r.jitter.toFixed(2)}</td>
                <td>{r.lag.toFixed(1)}</td>
                <td>{r.offset.toFixed(1)}</td>
                <td>{r.missed.toFixed(1)}</td>
                <td>
                  {r.leak.toFixed(1)} ({r.leakMean.toFixed(1)})
                </td>
                <td>{perf ? `${perf.fps.toFixed(1)} / ${perf.modelMs.toFixed(1)} / ${perf.readMs.toFixed(1)} / ${perf.baseMs.toFixed(1)}` : "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <div className="mt-5 overflow-x-auto">
        <table className="border-separate border-spacing-2">
          <thead>
            <tr>
              <th />
              {PHOTOS.map((photo) => (
                <th key={photo.id} className="text-left font-bold uppercase">
                  {photo.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <th className="text-left align-top font-bold w-28">{row.name}</th>
                {PHOTOS.map((photo) => {
                  const cell = cells[`${photo.id}/${row.id}`];
                  const check = cell?.check;
                  return (
                    <td key={photo.id} className="align-top">
                      <div className="w-56 aspect-[3/4] bg-black/5 rounded overflow-hidden">
                        {cell && (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={cell.url}
                            alt={`${row.name} on ${photo.label}`}
                            className="w-full h-full object-cover"
                            style={grey ? { filter: "grayscale(1)" } : undefined}
                          />
                        )}
                      </div>
                      {check && (
                        <p className={check.contrast < 0.95 || check.textureError > 6 ? "text-red-600" : "text-graphite"}>
                          L {check.lBefore.toFixed(3)}→{check.lAfter.toFixed(3)} · spread {check.spread.toFixed(2)} · h{" "}
                          {check.hue.toFixed(0)}° C {check.chroma.toFixed(3)}
                          <br />
                          shift {check.shift >= 0 ? "+" : ""}
                          {check.shift.toFixed(1)} · contrast {check.contrast.toFixed(2)} · texture{" "}
                          {check.textureError.toFixed(1)}
                        </p>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* The engine draws here; it only needs to exist, the grid shows its captures */}
      <div aria-hidden="true" className="fixed -left-[10000px] top-0 w-[480px] h-[640px]">
        <div ref={hostRef} className="w-full h-full" />
        <video ref={videoRef} playsInline muted className="absolute w-px h-px opacity-0 pointer-events-none" />
      </div>
    </main>
  );
}
