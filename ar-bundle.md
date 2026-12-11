# ColourPig AR Files Bundle

## `src/components/ar/hair-try-on-modal.tsx`

```tsx
"use client";

import React, { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ArrowLeftRight,
  Camera,
  CameraOff,
  ChevronLeft,
  ChevronRight,
  ChevronsLeftRight,
  Download,
  ImageUp,
  Lightbulb,
  Sun,
  LoaderCircle,
  ScanFace,
  Share2,
  ShieldCheck,
  ShoppingBag,
  SquareSplitHorizontal,
  SwitchCamera,
  X,
} from "lucide-react";
import Image from "@/components/ui/image";
import { SnoutIcon } from "@/components/brand/logo";
import { findShade } from "@/data/catalog";
import { swatchThumbnail } from "@/data/shades";
import { canTryOnShade } from "./hair-try-on";
import { TryOnConsent, hasTryOnConsent } from "./try-on-consent";
import { useCatalog } from "@/context/catalog-context";
import { useStore } from "@/context/store-context";
import { HairTryOnEngine, TryOnError, TryOnErrorCode, TryOnFrameInfo } from "@/lib/ar/hair-try-on-engine";
import { getHairShadeProfile, loadSwatchProfile } from "@/lib/ar/shade-profiles";
import { DEFAULT_TUNING, TUNING_SLIDERS, type TryOnTuning } from "@/lib/ar/tuning";

export interface HairTryOnModalProps {
  /** Shade to start on, e.g. "shade-4" */
  initialShadeId: string;
  /** Shade of the product page underneath, if any (no longer used by the layout) */
  pageShadeId?: string;
  onClose: () => void;
}

type View = "intro" | "starting" | "camera" | "photo" | "error";
type Facing = "user" | "environment";
type Tab = "shades" | "compare";
type Source = "camera" | "photo";

const PROBLEMS: Record<TryOnErrorCode, { title: string; body: string; offerPhoto: boolean }> = {
  "camera-denied": {
    title: "Camera access is blocked",
    body: "Allow the camera for this site in your browser's address bar, then try again. You can also try the shade on a photo.",
    offerPhoto: true,
  },
  "camera-missing": {
    title: "No camera found",
    body: "Connect a camera and try again, or try the shade on a photo.",
    offerPhoto: true,
  },
  "camera-busy": {
    title: "The camera couldn't start",
    body: "Another app may be using it. Close that app and try again, or try the shade on a photo.",
    offerPhoto: true,
  },
  "photo-failed": {
    title: "That photo couldn't be opened",
    body: "Choose a JPG or PNG photo and try again.",
    offerPhoto: true,
  },
  unsupported: {
    title: "Try-on isn't supported here",
    body: "Open this page in a current version of Chrome, Safari, Edge or Firefox.",
    offerPhoto: false,
  },
  "load-failed": {
    title: "The try-on couldn't load",
    body: "Check your connection and try again.",
    offerPhoto: false,
  },
  "context-lost": {
    title: "The preview stopped",
    body: "Your device paused the graphics. Start the try-on again.",
    offerPhoto: false,
  },
};

const STAGE_BUTTON =
  "h-11 px-4 rounded-full bg-black/45 hover:bg-black/60 backdrop-blur-md border border-white/20 text-white text-[11px] font-mono font-bold uppercase tracking-wider flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed";

/** Round icon button floating on the picture */
const ROUND_BUTTON =
  "w-10 h-10 shrink-0 rounded-full bg-white/95 hover:bg-white text-obsidian shadow-md flex items-center justify-center transition-colors cursor-pointer";

/** "No.4 Medium Brown" becomes "Medium Brown" */
const shortName = (name: string) => name.replace(/No\.\S+\s*/, "");

const NOTHING_SEEN: TryOnFrameInfo = { hairVisible: true, lowLight: false, hairLevel: null };

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function HairTryOnModal({ initialShadeId, onClose }: HairTryOnModalProps) {
  const store = useStore();
  const { shades: allShades } = useCatalog();
  // Shades can be left out of the try-on (see canTryOnShade)
  const shades = allShades.filter((s) => canTryOnShade(s.id));

  const [shadeId, setShadeId] = useState(initialShadeId);
  const shade = findShade(shades, shadeId) ?? shades[0];
  const kit = shade.kits.find((k) => k.id === "starter-system") ?? shade.kits[0];

  const [view, setView] = useState<View>("intro");
  const [problem, setProblem] = useState<TryOnErrorCode>("load-failed");
  const [progress, setProgress] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [info, setInfo] = useState<TryOnFrameInfo>(NOTHING_SEEN);
  const [comparing, setComparing] = useState(false);
  const [split, setSplit] = useState(0.5);
  const [facing, setFacing] = useState<Facing>("user");
  const [canFlip, setCanFlip] = useState(false);
  const [shot, setShot] = useState<{ url: string; file: File } | null>(null);
  const [tab, setTab] = useState<Tab>("shades");
  // Set while the consent card is open: "open" when it greets them as the try-on opens,
  // otherwise what to start once they agree
  const [asking, setAsking] = useState<Source | "open" | null>(() => (hasTryOnConsent() ? null : "open"));
  const [lightTip, setLightTip] = useState(false);
  // Screen light: the screen glows white around the picture to light the shopper's face in a
  // dark room, so the camera sees their hair. It only changes the screen, never the try-on itself.
  const [screenLight, setScreenLight] = useState(false);

  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const shadeRowRef = useRef<HTMLDivElement>(null);
  // Which ends of the shade row have more shades hidden past them
  const [more, setMore] = useState({ left: false, right: false });
  const hostRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const engineRef = useRef<HairTryOnEngine | null>(null);

  const live = view === "camera" || view === "photo";

  const fail = useCallback((error: unknown) => {
    setProblem(error instanceof TryOnError ? error.code : "load-failed");
    setView("error");
  }, []);

  // The engine lives as long as the modal; "Try again" builds a fresh one
  useEffect(() => {
    const host = hostRef.current;
    const video = videoRef.current;
    if (!host || !video) return;

    const engine = new HairTryOnEngine({
      container: host,
      video,
      label: "Preview of the selected hair shade on you",
      onInfo: setInfo,
      onError: fail,
    });
    engineRef.current = engine;

    // Start downloading the model straight away so the camera opens sooner
    let active = true;
    engine
      .load((fraction) => {
        if (active) setProgress((shown) => (fraction >= 1 || fraction - shown >= 0.02 ? fraction : shown));
      })
      .catch((error) => active && fail(error));

    const observer = new ResizeObserver(() => engine.resize());
    observer.observe(host);

    return () => {
      active = false;
      observer.disconnect();
      engine.destroy();
      engineRef.current = null;
    };
  }, [attempt, fail]);

  useEffect(() => {
    engineRef.current?.setShade(getHairShadeProfile(shade));

    // A shade without measured tones starts from an estimate and switches to
    // tones read from its swatch photo as soon as that has loaded
    let current = true;
    void loadSwatchProfile(shade).then((profile) => {
      if (current && profile) engineRef.current?.setShade(profile);
    });
    return () => {
      current = false;
    };
  }, [shade, attempt]);

  // Fine-tuning sliders for the dye blend, shown only when the page is opened with ?tune
  const [tuneMode] = useState(() => new URLSearchParams(window.location.search).has("tune"));
  const [tuning, setTuning] = useState<TryOnTuning>(DEFAULT_TUNING);
  // With ?tune, how the live camera keeps up (to check on slower phones)
  const [stats, setStats] = useState<HairTryOnEngine["stats"] | null>(null);
  useEffect(() => {
    if (!tuneMode) return;
    const timer = window.setInterval(() => setStats(engineRef.current?.stats ?? null), 1000);
    return () => window.clearInterval(timer);
  }, [tuneMode]);
  useEffect(() => {
    engineRef.current?.setTuning(tuning);
  }, [tuning, attempt]);

  useEffect(() => {
    engineRef.current?.setCompare(comparing && live ? split : null);
  }, [comparing, split, live, attempt]);

  // Lock the page behind, close on Escape, and give focus back to the opener afterwards
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialogRef.current?.focus();
    return () => {
      document.body.style.overflow = overflow === "hidden" ? "" : overflow;
      opener?.focus?.();
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (asking === "open") onClose();
      else if (asking) setAsking(null);
      else if (shot) setShot(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [asking, shot, onClose]);

  // A lighting tip for the first few seconds of each camera session
  useEffect(() => {
    if (!lightTip) return;
    const timer = window.setTimeout(() => setLightTip(false), 4500);
    return () => window.clearTimeout(timer);
  }, [lightTip]);

  useEffect(() => {
    if (!shot) return;
    return () => URL.revokeObjectURL(shot.url);
  }, [shot]);

  const startCamera = async (face: Facing = facing) => {
    const engine = engineRef.current;
    if (!engine) return;
    setView("starting");
    setFacing(face);
    setInfo(NOTHING_SEEN);
    try {
      if (!(await engine.startCamera(face))) return;
      setView("camera");
      setLightTip(true);
      const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      setCanFlip(devices.filter((device) => device.kind === "videoinput").length > 1);
    } catch (error) {
      fail(error);
    }
  };

  // Leaving the tab or app (or locking the phone) stops the camera and its light, so nothing
  // runs in the background; coming back starts it again with the same lens
  const pausedCamera = useRef(false);
  const onVisibility = useEffectEvent(() => {
    if (document.hidden) {
      if (view !== "camera") return;
      pausedCamera.current = true;
      engineRef.current?.stopSource();
    } else if (pausedCamera.current) {
      // Wait a moment first: on Android the photo picker hides the page too, and coming back
      // from it with a photo must show that photo, not restart the camera over it
      window.setTimeout(() => {
        if (!pausedCamera.current) return;
        pausedCamera.current = false;
        void startCamera();
      }, 400);
    }
  });
  useEffect(() => {
    const handle = () => onVisibility();
    document.addEventListener("visibilitychange", handle);
    return () => document.removeEventListener("visibilitychange", handle);
  }, []);

  const openPhoto = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) pausedCamera.current = false;
    const engine = engineRef.current;
    if (!file || !engine) return;
    setView("starting");
    setInfo(NOTHING_SEEN);
    try {
      if (!(await engine.showPhoto(file))) return;
      setView("photo");
    } catch (error) {
      fail(error);
    }
  };

  const takePhoto = async () => {
    try {
      const blob = await engineRef.current?.capture();
      if (!blob) return;
      const name = `colourpig-${shade.code.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-try-on.jpg`;
      setShot({ url: URL.createObjectURL(blob), file: new File([blob], name, { type: "image/jpeg" }) });
    } catch (error) {
      fail(error);
    }
  };

  const saveShot = () => {
    if (!shot) return;
    const link = document.createElement("a");
    link.href = shot.url;
    link.download = shot.file.name;
    link.click();
  };

  const canShare =
    !!shot && typeof navigator.canShare === "function" && navigator.canShare({ files: [shot.file] });

  const shareShot = async () => {
    if (!shot) return;
    try {
      await navigator.share({ files: [shot.file], title: `${shade.name} try-on` });
    } catch {
      /* Share sheet dismissed */
    }
  };

  const checkShadeRow = useCallback(() => {
    const row = shadeRowRef.current;
    if (!row) return;
    const left = row.scrollLeft > 4;
    const right = row.scrollLeft + row.clientWidth < row.scrollWidth - 4;
    setMore((now) => (now.left === left && now.right === right ? now : { left, right }));
  }, []);

  // The observer reports straight away, then again whenever the row changes size
  useEffect(() => {
    const row = shadeRowRef.current;
    if (!row) return;
    const observer = new ResizeObserver(checkShadeRow);
    observer.observe(row);
    return () => observer.disconnect();
  }, [tab, shades.length, checkShadeRow]);

  const slideShades = (direction: 1 | -1) => {
    const row = shadeRowRef.current;
    row?.scrollBy({ left: direction * row.clientWidth * 0.7, behavior: "smooth" });
  };

  /** Camera or photo, but only once they've agreed to the try-on consent */
  const begin = (source: Source) => {
    if (!hasTryOnConsent()) {
      setAsking(source);
      return;
    }
    if (source === "camera") void startCamera();
    else fileRef.current?.click();
  };

  // Saying no to the greeting closes the try-on, as there's nothing it can do without consent
  const cancelConsent = () => {
    if (asking === "open") onClose();
    else setAsking(null);
  };

  // Runs inside the click on "I consent", so the file picker is still allowed to open
  const consented = () => {
    const source = asking;
    setAsking(null);
    if (source === "camera") void startCamera();
    else if (source === "photo") fileRef.current?.click();
  };

  const backToStart = () => {
    engineRef.current?.stopSource();
    setLightTip(false);
    setComparing(false);
    setTab("shades");
    setView("intro");
  };

  const openTab = (next: Tab) => {
    setTab(next);
    // The compare tab shows the split straight away, like flipping a switch
    setComparing(next === "compare");
  };

  const retry = () => {
    setProgress(0);
    setView("intro");
    setAttempt((n) => n + 1);
  };

  const addToBag = () => {
    store.addToCart({
      id: `${shade.id}-${kit.id}`,
      name:
        kit.id === "starter-system"
          ? `Colourpig Starter System | ${shade.name}`
          : `Colourpig ${kit.name} | ${shade.name}`,
      variant: `Shade ${shade.code} • ${kit.subtitle}`,
      price: kit.price,
      image: shade.cardImage,
      shadeCode: shade.code,
      shadeHex: shade.hex,
    });
    // The bag opens itself; step out of its way
    onClose();
  };

  const moveSplit = (clientX: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (rect) setSplit(Math.min(0.94, Math.max(0.06, (clientX - rect.left) / rect.width)));
  };

  const trapFocus = (event: React.KeyboardEvent) => {
    if (event.key !== "Tab") return;
    const items = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []).filter(
      (item) => !item.closest("[inert]")
    );
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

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

      {/* A tall, phone-shaped frame: the picture on top, a sheet of shades underneath */}
      <div className="relative z-10 flex flex-col w-full sm:max-w-[420px] h-[100dvh] bg-obsidian text-obsidian overflow-hidden shadow-2xl">
        <div inert={!!asking} className="relative flex flex-col flex-1 min-h-0">
          {/* ------------------------------------------------ Stage: the preview */}
          <div ref={stageRef} className="relative flex-1 min-h-0 bg-obsidian overflow-hidden select-none">
            <video ref={videoRef} playsInline muted aria-hidden="true" className="absolute w-px h-px opacity-0 pointer-events-none" />
            {/* The engine adds its canvas here */}
            <div
              ref={hostRef}
              className={`absolute inset-0 transition-opacity duration-300 ${live ? "opacity-100" : "opacity-0"}`}
            />
            {glowing && (
              <div
                aria-hidden="true"
                className="absolute inset-0 z-[5] pointer-events-none"
                style={{ boxShadow: "inset 0 0 0 16px #fff, inset 0 0 80px 36px rgba(255,255,255,0.85)" }}
              />
            )}
            <input ref={fileRef} type="file" accept="image/*" onChange={openPhoto} className="hidden" tabIndex={-1} />

            {view === "intro" && (
              <div className="absolute inset-0 flex flex-col items-center justify-end text-center text-white px-6 pt-16 pb-[164px] overflow-hidden">
                <Image
                  src={shade.modelImage}
                  alt=""
                  fill
                  sizes="(max-width: 640px) 100vw, 500px"
                  className="object-cover object-top opacity-50"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-obsidian/60 via-obsidian/40 to-obsidian/10" />

                <div className="relative max-w-sm flex flex-col items-center">
                  <div className="w-full flex flex-col gap-2">
                    <button
                      type="button"
                      onClick={() => begin("camera")}
                      className="h-11 shrink-0 rounded-full bg-white hover:bg-platinum text-obsidian font-mono text-[11px] font-bold tracking-widest uppercase flex items-center justify-center gap-2 transition-colors cursor-pointer"
                    >
                      <Camera className="w-4 h-4" />
                      Start live camera
                    </button>
                    <button
                      type="button"
                      onClick={() => begin("photo")}
                      className="h-11 shrink-0 rounded-full border border-white/50 hover:bg-white/10 text-white font-mono text-[11px] font-bold tracking-widest uppercase flex items-center justify-center gap-2 transition-colors cursor-pointer"
                    >
                      <ImageUp className="w-4 h-4" />
                      Upload a photo
                    </button>
                  </div>

                  <p className="mt-4 flex items-start gap-1.5 text-left text-[10px] font-mono text-ash">
                    <ShieldCheck className="w-3 h-3 mt-px shrink-0" />
                    Processed on your device. Nothing is uploaded or stored.
                  </p>
                </div>
              </div>
            )}

            {view === "starting" && (
              <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-4 text-white px-6">
                <SnoutIcon className="w-10 h-10 animate-pulse" />
                <p className="text-xs font-mono font-bold uppercase tracking-wider">
                  {progress < 1 ? `Loading try-on ${Math.round(progress * 100)}%` : "Starting"}
                </p>
                {progress < 1 ? (
                  <div className="w-44 h-1 rounded-full bg-white/15 overflow-hidden">
                    <div className="h-full bg-white rounded-full transition-[width] duration-200" style={{ width: `${progress * 100}%` }} />
                  </div>
                ) : (
                  <LoaderCircle className="w-5 h-5 animate-spin text-ash" />
                )}
              </div>
            )}

            {view === "error" && (
              <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center text-center text-white px-6">
                <span className="w-12 h-12 rounded-full bg-white/10 border border-white/25 flex items-center justify-center">
                  <CameraOff className="w-5 h-5" />
                </span>
                <p className="mt-5 font-headline font-bold text-xl uppercase tracking-wider">{issue.title}</p>
                <p className="mt-2.5 max-w-xs text-sm text-platinum">{issue.body}</p>
                <div className="mt-6 flex flex-wrap justify-center gap-2.5">
                  <button type="button" onClick={retry} className={`${STAGE_BUTTON} bg-white hover:bg-platinum text-obsidian border-transparent`}>
                    Try again
                  </button>
                  {issue.offerPhoto && (
                    <button type="button" onClick={() => begin("photo")} className={STAGE_BUTTON}>
                      <ImageUp className="w-4 h-4" />
                      Use a photo
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Top bar: always there, so the try-on can be left from any step */}
            <div className="absolute top-0 inset-x-0 z-10 p-3 sm:p-4 flex items-start justify-between gap-2 pointer-events-none">
              <div className="flex items-center gap-2 pointer-events-auto">
                {live ? (
                  <div className="flex flex-col items-start gap-3">
                    <button type="button" onClick={backToStart} aria-label="Back to start" title="Back to start" className={ROUND_BUTTON}>
                      <ArrowLeft className="w-[18px] h-[18px]" />
                    </button>
                    {!comparing && (
                      <button
                        type="button"
                        onClick={() => (view === "camera" ? fileRef.current?.click() : startCamera())}
                        className="-ml-3 sm:-ml-4 h-10 pl-3 pr-4 rounded-r-full bg-white/95 hover:bg-white text-obsidian shadow-md font-mono text-[10px] font-bold uppercase tracking-wider flex items-center gap-2 cursor-pointer"
                      >
                        <ArrowLeftRight className="w-4 h-4" />
                        {view === "camera" ? "Photo" : "Camera"}
                      </button>
                    )}
                  </div>
                ) : null}
              </div>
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
                {view === "camera" && canFlip && (
                  <button
                    type="button"
                    onClick={() => startCamera(facing === "user" ? "environment" : "user")}
                    aria-label="Switch camera"
                    className={ROUND_BUTTON}
                  >
                    <SwitchCamera className="w-[18px] h-[18px]" />
                  </button>
                )}
                {live && (
                  <button
                    type="button"
                    onClick={addToBag}
                    disabled={!kit.available}
                    aria-label={kit.available ? `Add ${shade.name} to bag, ${store.formatPrice(kit.price)}` : "Sold out"}
                    title={kit.available ? `Add to bag · ${store.formatPrice(kit.price)}` : "Sold out"}
                    className={`${ROUND_BUTTON} disabled:opacity-50`}
                  >
                    <ShoppingBag className="w-[18px] h-[18px]" />
                  </button>
                )}
                {live && (
                  <button
                    type="button"
                    onClick={takePhoto}
                    aria-label={view === "camera" ? "Take a photo" : "Save this look"}
                    title={view === "camera" ? "Take a photo" : "Save this look"}
                    className={ROUND_BUTTON}
                  >
                    {view === "camera" ? <Camera className="w-[18px] h-[18px]" /> : <Download className="w-[18px] h-[18px]" />}
                  </button>
                )}
                <button type="button" onClick={onClose} aria-label="Close try-on" className={ROUND_BUTTON}>
                  <X className="w-[18px] h-[18px]" />
                </button>
              </div>
            </div>

            {live && (
              <>
                {hint && (
                  <div className="absolute inset-x-0 top-[40%] z-10 flex justify-center px-6 pointer-events-none">
                    <div className="max-w-[320px] px-4 py-3 rounded-2xl bg-obsidian/75 backdrop-blur-md text-white text-[12px] leading-snug font-medium">
                      <p role="status" className="flex items-center gap-2.5">
                        <hint.icon className="w-5 h-5 shrink-0 text-pantone-yellow" strokeWidth={1.5} />
                        {hint.text}
                      </p>
                      {hint.offerLight && (
                        <button
                          type="button"
                          onClick={() => setScreenLight(true)}
                          className="pointer-events-auto mt-2.5 w-full h-9 rounded-full bg-white hover:bg-platinum text-obsidian font-mono text-[10px] font-bold uppercase tracking-widest flex items-center justify-center gap-2 cursor-pointer"
                        >
                          <Sun className="w-3.5 h-3.5" />
                          Turn on screen light
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {comparing && (
                  <>
                    <span className="absolute bottom-[156px] left-3 z-10 px-2.5 py-1 rounded-full bg-black/55 text-white text-[10px] font-mono font-bold uppercase tracking-wider pointer-events-none">
                      Before
                    </span>
                    <span className="absolute bottom-[156px] right-3 z-10 px-2.5 py-1 rounded-full bg-white text-obsidian text-[10px] font-mono font-bold uppercase tracking-wider pointer-events-none">
                      After
                    </span>
                    <div
                      className="absolute inset-y-0 w-11 -ml-[22px] flex justify-center cursor-ew-resize touch-none"
                      style={{ left: `${split * 100}%` }}
                      onPointerDown={(event) => {
                        event.currentTarget.setPointerCapture(event.pointerId);
                        moveSplit(event.clientX);
                      }}
                      onPointerMove={(event) => {
                        if (event.currentTarget.hasPointerCapture(event.pointerId)) moveSplit(event.clientX);
                      }}
                    >
                      <span className="w-0.5 h-full bg-white shadow-[0_0_6px_rgba(0,0,0,0.5)]" />
                      <button
                        type="button"
                        role="slider"
                        aria-label="Before and after divider"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round(split * 100)}
                        onKeyDown={(event) => {
                          if (event.key === "ArrowLeft") setSplit((s) => Math.max(0.06, s - 0.04));
                          if (event.key === "ArrowRight") setSplit((s) => Math.min(0.94, s + 0.04));
                        }}
                        className="absolute top-1/2 -translate-y-1/2 w-10 h-10 rounded-full bg-white text-obsidian shadow-lg flex items-center justify-center cursor-ew-resize"
                      >
                        <ChevronsLeftRight className="w-4 h-4" />
                      </button>
                    </div>
                  </>
                )}

              </>
            )}

            {shot && (
              <div className="absolute inset-0 z-20 bg-obsidian flex flex-col">
                <div className="relative flex-1 min-h-0">
                  {/* A just-captured picture held in memory; next/image can't optimise a blob: URL */}
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={shot.url} alt={`You wearing ${shade.name}`} className="absolute inset-0 w-full h-full object-contain" />
                </div>
                <div className="shrink-0 px-3 pt-4 pb-9 flex flex-wrap items-center justify-center gap-2.5">
                  <button type="button" onClick={() => setShot(null)} className={STAGE_BUTTON}>
                    Back
                  </button>
                  <button type="button" onClick={saveShot} className={`${STAGE_BUTTON} !bg-white !text-obsidian`}>
                    <Download className="w-4 h-4" />
                    Save photo
                  </button>
                  {canShare && (
                    <button type="button" onClick={shareShot} className={STAGE_BUTTON}>
                      <Share2 className="w-4 h-4" />
                      Share
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* ------------------------------------------------ Sheet: shades and compare, floating over the picture */}
          <div className="absolute inset-x-0 bottom-0 z-10 flex flex-col [text-shadow:0_1px_3px_rgba(0,0,0,0.85),0_0_8px_rgba(0,0,0,0.45)]">
            <h2 id="try-on-title" className="sr-only">
              Virtual try-on: {shade.name}
            </h2>

            {tab === "shades" ? (
              <div className="relative">
                <div
                  ref={shadeRowRef}
                  role="radiogroup"
                  aria-label="Shade"
                  onScroll={checkShadeRow}
                  className="flex gap-2 px-3 pt-2.5 pb-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                >
                  {shades.map((option) => {
                    const active = option.id === shade.id;
                    return (
                      <button
                        key={option.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        aria-label={option.name}
                        title={option.name}
                        onClick={() => setShadeId(option.id)}
                        className="shrink-0 w-[64px] pt-1 flex flex-col items-center gap-1.5 cursor-pointer group"
                      >
                        <span
                          className={`relative block w-11 h-11 rounded-full transition-all ${
                            active ? "ring-2 ring-white ring-offset-2 ring-offset-transparent" : "ring-1 ring-white/30 group-hover:-translate-y-0.5"
                          }`}
                          style={{ backgroundColor: option.hex }}
                        >
                          {/* The bundled clean swatch circle (as the site's round swatches use): it fills its
                              frame edge to edge, so it fits the tile exactly with no zoom or offset to go wrong */}
                          <span className="absolute inset-0 rounded-full overflow-hidden isolate [-webkit-mask-image:-webkit-radial-gradient(white,black)]">
                            <Image src={swatchThumbnail(option)} alt="" fill sizes="88px" className="object-cover" />
                          </span>
                        </span>
                        <span
                          className={`w-full line-clamp-2 text-center font-mono text-[9px] leading-tight ${
                            active ? "font-bold text-white" : "font-medium text-white/80"
                          }`}
                        >
                          {option.code} {shortName(option.name)}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {/* An arrow on each edge, only where more shades are hidden */}
                {(["left", "right"] as const).map((side) => (
                  <div
                    key={side}
                    className={`absolute inset-y-0 ${side === "left" ? "left-0" : "right-0"} w-10 flex items-center pointer-events-none ${
                      side === "left" ? "justify-start pl-1" : "justify-end pr-1"
                    } transition-opacity duration-200 ${more[side] ? "opacity-100" : "opacity-0"}`}
                  >
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-hidden="true"
                      onClick={() => slideShades(side === "left" ? -1 : 1)}
                      className={`-mt-5 w-7 h-7 rounded-full bg-white/90 text-obsidian shadow-md flex items-center justify-center cursor-pointer hover:bg-white ${more[side] ? "pointer-events-auto" : ""}`}
                    >
                      {side === "left" ? <ChevronLeft className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="px-3 pt-2.5 pb-2 flex justify-center">
                <button
                  type="button"
                  onClick={() => setComparing((on) => !on)}
                  aria-pressed={comparing}
                  disabled={!live}
                  className={`w-[88px] h-[74px] rounded-xl flex flex-col items-center justify-center gap-2 text-[10px] font-mono font-bold uppercase tracking-wider transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                    comparing ? "bg-white text-obsidian [text-shadow:none]" : "bg-white/15 hover:bg-white/25 backdrop-blur-sm text-white"
                  }`}
                >
                  <SquareSplitHorizontal className="w-6 h-6" strokeWidth={1.4} />
                  Before / after
                </button>
              </div>
            )}

            {tuneMode && (
              <div className="mx-4 mt-2 p-3 max-h-48 overflow-y-auto rounded-xl bg-white/95 [text-shadow:none] space-y-2.5">
                <div className="flex items-center justify-between">
                  <p className="text-[11px] font-mono font-bold uppercase tracking-wider">
                    Tuning
                    {view === "camera" && stats && (
                      <span className="ml-2 font-normal normal-case tracking-normal text-graphite">
                        {stats.fps} fps · model {stats.modelMs} ms (start {stats.startMs}, read {stats.readMs}, rest of frame {stats.baseMs}) · {stats.size} · {stats.delegate}
                      </span>
                    )}
                  </p>
                  <div className="flex gap-3 text-[10px] font-mono underline">
                    <button type="button" className="cursor-pointer" onClick={() => setTuning(DEFAULT_TUNING)}>
                      Reset
                    </button>
                    <button
                      type="button"
                      className="cursor-pointer"
                      onClick={() => void navigator.clipboard?.writeText(JSON.stringify(tuning, null, 2))}
                    >
                      Copy values
                    </button>
                  </div>
                </div>
                {TUNING_SLIDERS.map(({ key, label, min, max, step }) => (
                  <label key={key} className="block">
                    <span className="flex justify-between text-[10px] font-mono text-graphite">
                      <span>{label}</span>
                      <span>{tuning[key]}</span>
                    </span>
                    <input
                      type="range"
                      min={min}
                      max={max}
                      step={step}
                      value={tuning[key]}
                      onChange={(event) => setTuning((current) => ({ ...current, [key]: Number(event.target.value) }))}
                      className="w-full accent-obsidian"
                    />
                  </label>
                ))}
              </div>
            )}

            {/* Tabs */}
            <div className="px-4 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
              <div role="tablist" aria-label="Try-on tools" className="relative mx-auto max-w-[220px] grid grid-cols-2">
                <span
                  aria-hidden="true"
                  className={`absolute inset-y-0 left-0 w-1/2 rounded-md bg-white transition-transform duration-300 ${
                    tab === "compare" ? "translate-x-full" : ""
                  }`}
                />
                {(["shades", "compare"] as const).map((name) => (
                  <button
                    key={name}
                    type="button"
                    role="tab"
                    aria-selected={tab === name}
                    disabled={name === "compare" && !live}
                    onClick={() => openTab(name)}
                    className={`relative h-8 rounded-md font-mono text-[10px] font-bold uppercase tracking-widest transition-colors cursor-pointer disabled:cursor-not-allowed disabled:text-white/40 ${
                      tab === name ? "text-obsidian [text-shadow:none]" : "text-white"
                    }`}
                  >
                    {name}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {asking && <TryOnConsent onAgree={consented} onCancel={cancelConsent} />}
      </div>
    </div>,
    document.body
  );
}

```

## `src/components/ar/hair-try-on.tsx`

```tsx
"use client";

import dynamic from "next/dynamic";
import { LoaderCircle } from "lucide-react";
import type { HairTryOnModalProps } from "./hair-try-on-modal";

// The try-on brings the camera, WebGL and segmentation code with it, so it is
// fetched only when a shopper opens it, never with the product page itself.
const HairTryOnModal = dynamic(() => import("./hair-try-on-modal").then((mod) => mod.HairTryOnModal), {
  ssr: false,
  loading: () => (
    <div role="status" aria-label="Opening try-on" className="fixed inset-0 z-[95] bg-obsidian/85 backdrop-blur-sm flex items-center justify-center">
      <LoaderCircle className="w-8 h-8 text-white animate-spin" />
    </div>
  ),
});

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

/** Starts fetching the try-on code early, e.g. when the pointer reaches its button. */
export function preloadHairTryOn() {
  void import("./hair-try-on-modal");
}

interface HairTryOnProps extends Omit<HairTryOnModalProps, "initialShadeId"> {
  /** Shade to open the try-on with; null keeps it closed */
  shadeId: string | null;
}

/** Virtual hair colour try-on. Render it once per page and open it by passing a shade id. */
export function HairTryOn({ shadeId, ...modalProps }: HairTryOnProps) {
  if (!shadeId) return null;
  return <HairTryOnModal initialShadeId={shadeId} {...modalProps} />;
}

```

## `src/components/ar/try-on-consent.tsx`

```tsx
"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { Check, X } from "lucide-react";

/**
 * Bump this when the consent wording changes in a way that needs shoppers to
 * agree again; older answers are then ignored.
 */
const CONSENT_KEY = "colourpig:try-on-consent";
const CONSENT_VERSION = "2026-11-28.2";

/** Whether this browser has already agreed to the current try-on consent. */
export function hasTryOnConsent() {
  try {
    return window.localStorage.getItem(CONSENT_KEY) === CONSENT_VERSION;
  } catch {
    return false;
  }
}

function rememberConsent() {
  try {
    window.localStorage.setItem(CONSENT_KEY, CONSENT_VERSION);
  } catch {
    /* Storage blocked (private mode): they'll simply be asked again next time */
  }
}

interface TryOnConsentProps {
  onAgree: () => void;
  onCancel: () => void;
}

const LINK = "underline underline-offset-2 font-semibold text-obsidian hover:text-black";

/**
 * Consent shown before the try-on can use the camera or a photo. Both boxes
 * must be ticked before it can be accepted.
 */
export function TryOnConsent({ onAgree, onCancel }: TryOnConsentProps) {
  const [processing, setProcessing] = useState(false);
  const [adult, setAdult] = useState(false);
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const ready = processing && adult;

  useEffect(() => {
    cardRef.current?.focus();
  }, []);

  const agree = () => {
    if (!ready) return;
    rememberConsent();
    onAgree();
  };

  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center p-5 bg-obsidian/55">
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="relative w-full max-w-[360px] max-h-full overflow-y-auto custom-drawer-scrollbar bg-white text-obsidian rounded-xl shadow-2xl px-5 pt-6 pb-5 outline-none"
      >
        <button
          type="button"
          onClick={onCancel}
          aria-label="Close"
          className="absolute top-2.5 right-2.5 w-8 h-8 rounded-full hover:bg-black/5 flex items-center justify-center cursor-pointer"
        >
          <X className="w-5 h-5" strokeWidth={2.2} />
        </button>

        <h3 id={titleId} className="px-8 text-center font-headline text-[18px] font-bold leading-tight">
          Your privacy, our promise
        </h3>

        <div className="mt-4 space-y-3 text-center text-[12px] leading-[1.45] font-medium">
          <p>To use Virtual Try-On, you must be at least 18 years old.</p>
          <p>
            Colourpig, a brand of Norman Brown Pty Ltd (&ldquo;Colourpig&rdquo;, &ldquo;we&rdquo; or &ldquo;us&rdquo;),
            lets you preview our hair colour shades on yourself with a virtual try-on. If you choose to use your live
            camera or upload a photo, your image is processed on your own device, only to show you the shade. It is
            never uploaded to us or stored.
          </p>
          <p>
            The use of this website is governed by our{" "}
            <Link href="/policies/privacy-policy" target="_blank" className={LINK}>
              Privacy Policy
            </Link>
          </p>
        </div>

        <div className="mt-5 space-y-4">
          <ConsentBox checked={processing} onChange={setProcessing}>
            I consent to the detection of my face and hair and the processing of my image as described in the{" "}
            <Link href="/policies/privacy-policy#virtual-try-on" target="_blank" className={LINK}>
              Virtual Try-On notice
            </Link>
            , including that it is processed on my device and is not stored, shared or used to identify me.
          </ConsentBox>
          <ConsentBox checked={adult} onChange={setAdult}>
            I am 18 or older and agree to the{" "}
            <Link href="/policies/terms-of-service" target="_blank" className={LINK}>
              Terms of Service
            </Link>
            , and understand the try-on shows a simulation, not a guaranteed result.
          </ConsentBox>
        </div>

        <button
          type="button"
          onClick={agree}
          disabled={!ready}
          className="mt-5 w-full h-11 rounded-lg bg-obsidian hover:bg-black text-white font-mono text-[12px] font-bold uppercase tracking-widest transition-colors cursor-pointer disabled:bg-[#9A9A9A] disabled:cursor-not-allowed"
        >
          I consent
        </button>
      </div>
    </div>
  );
}

function ConsentBox({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <label className="flex gap-3 cursor-pointer text-[12px] leading-[1.45] font-medium">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="peer sr-only" />
      <span
        aria-hidden="true"
        className={`mt-px w-[18px] h-[18px] shrink-0 border-[1.5px] border-obsidian flex items-center justify-center peer-focus-visible:ring-2 peer-focus-visible:ring-obsidian peer-focus-visible:ring-offset-2 ${
          checked ? "bg-obsidian text-white" : "bg-white"
        }`}
      >
        {checked && <Check className="w-3 h-3" strokeWidth={3} />}
      </span>
      <span>{children}</span>
    </label>
  );
}

```

## `src/components/ar/try-on-stability.ts`

```ts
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

```

## `src/components/ar/try-on-test-grid.tsx`

```tsx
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

```

## `src/app/try-on-test/page.tsx`

```tsx
import { notFound } from "next/navigation";
import { TryOnTestGrid } from "@/components/ar/try-on-test-grid";

// A development tool: renders every try-on shade on fixed test photos. Not part of the shop.
export default function TryOnTestPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <TryOnTestGrid />;
}

```

## `src/lib/ar/hair-try-on-engine.ts`

```ts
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

```

## `src/lib/ar/hair-shaders.ts`

```ts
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

```

## `src/lib/ar/mask-motion.ts`

```ts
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

```

## `src/lib/ar/oklab.ts`

```ts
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

```

## `src/lib/ar/shade-profiles.ts`

```ts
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

/** Whether a dye shade with this swatch colour is drawn as a light shade (see `light`) */
const isLight = (swatch: OkLch) => swatch.L >= LIGHT_SWATCH_L;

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

```

## `src/lib/ar/tone-curve.ts`

```ts
/**
 * Builds the lookup table the hair try-on shader recolours with.
 *
 * The table answers one question for every brightness a hair pixel can have:
 * "what should this pixel look like in the chosen shade?". It is built from
 * two things measured live: how bright the wearer's hair is (its darkest
 * shadows, its median, its highlights) and how well lit the scene is.
 *
 * The wearer's median hair brightness lands on the shade's median tone, and
 * their shadows and highlights are laid onto the shade's shadow and highlight
 * tones. So the head keeps its shape and shine, but in the new colour, and
 * grey strands are pulled down to the shade's own highlight level rather than
 * staying bright.
 */

import { HairShadeProfile, MID_STOP, Rgb, STOP_QUANTILES, luma } from "./shade-profiles";
import { linearToOklab, toLinear } from "./oklab";

/** Entries in the table (one per 8-bit brightness level) */
export const LUT_SIZE = 256;

/*
 * How steeply brightness may be stretched. Turning very dark hair light means
 * stretching a narrow band of near-black values across a wide range, which
 * also stretches camera noise; the cap keeps that under control.
 */
const MAX_SLOPE = 3.2;
const MIN_SLOPE = 0.25;

/*
 * How far the darkest hair may be lifted off black, as a share of the median
 * tone. With MAX_SLOPE this sets how much lighter than the wearer's hair a
 * shade can be drawn: about 4.5 times. Past that there is no detail left in
 * the picture to carry it: near-black hair pushed up to blonde comes out as
 * one flat tone, like paint. So a shade further away than that is drawn as
 * light as the hair can believably go, in that shade's colouring, with its
 * shadows still dark. (Root colour can't lift dark hair that far in real life
 * either, so this is also the truer preview.)
 */
const BLACK_LIFT = 0.3;

export interface ToneInputs {
  /** Brightness of the wearer's hair at each of STOP_QUANTILES (0–1) */
  hair: ArrayLike<number>;
  /** How well lit the scene is, relative to the photos the shade tones were measured from (1 = the same) */
  exposure: number;
  /** Colour of the light in the scene, normalised to brightness 1 */
  tint: Rgb;
  /** Light shades only: OKLab lightness of the wearer's hair at each of STOP_QUANTILES */
  hairL?: ArrayLike<number>;
  /** Light shades only: how far the hair's tones move toward the worn ones (tuning `lightLift`) */
  lightLift?: number;
}

export interface ToneResult {
  /** 0–0.7: how much to smooth pixel noise before recolouring (higher when lightening dark hair) */
  denoise: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const smoothstep = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a || 1e-6), 0, 1);
  return t * t * (3 - 2 * t);
};

/**
 * Colour of the shade at a given brightness, following its shadow → highlight tones.
 * `shineFade` is how far the brightest shine fades toward the colour of the light.
 */
function shadeColourAt(stops: Rgb[], lumas: number[], y: number, shineFade: number, out: Rgb) {
  const last = stops.length - 1;
  let saturation = 1;
  let i = 0;
  let u = 0;

  if (y <= lumas[0]) {
    // Deeper than the shade's darkest measured tone: a touch richer as it falls away
    saturation = 1 + 0.15 * (1 - y / lumas[0]);
  } else if (y >= lumas[last]) {
    // Brighter than its brightest: shine picks up the colour of the light
    i = last;
    saturation = 1 - shineFade * clamp((y - lumas[last]) / (1 - lumas[last] + 1e-3), 0, 1);
  } else {
    while (i < last - 1 && y > lumas[i + 1]) i++;
    u = (y - lumas[i]) / (lumas[i + 1] - lumas[i] || 1e-6);
  }

  const a = stops[i];
  const b = stops[Math.min(i + 1, last)];
  const r = a[0] + (b[0] - a[0]) * u;
  const g = a[1] + (b[1] - a[1]) * u;
  const bl = a[2] + (b[2] - a[2]) * u;
  const k = y / Math.max(r * 0.299 + g * 0.587 + bl * 0.114, 1e-4);
  out[0] = y + (r * k - y) * saturation;
  out[1] = y + (g * k - y) * saturation;
  out[2] = y + (bl * k - y) * saturation;
}

/**
 * Fills `out` (LUT_SIZE × RGBA, 0–1 floats).
 *
 * Colour shades: RGB is the recoloured pixel and A its brightness.
 * Gloss (Clear): RGB is unused and A is a brightness change around 0.5
 * (0.5 = unchanged), because Clear keeps the wearer's own colour.
 */
export function buildToneLut(profile: HairShadeProfile, inputs: ToneInputs, out: Float32Array): ToneResult {
  const n = STOP_QUANTILES.length;
  if (profile.kind === "colour" && profile.light && inputs.hairL) {
    buildLightLut(profile, inputs, out);
    return { denoise: 0 };
  }

  // The wearer's hair brightness at each quantile, forced to rise steadily
  const src: number[] = [];
  for (let i = 0; i < n; i++) {
    const v = clamp(inputs.hair[i], 0.004, 0.996);
    src.push(i > 0 ? Math.max(v, src[i - 1] + 0.006) : v);
  }

  if (profile.kind === "gloss") {
    const top = Math.min(1, src[n - 1] + 0.1);
    for (let x = 0; x < LUT_SIZE; x++) {
      const v = x / (LUT_SIZE - 1);
      const shine = smoothstep(src[MID_STOP], top, v);
      const depth = 1 - smoothstep(src[0], src[MID_STOP], v);
      // Brighter highlights, slightly deeper shadows: the look of a gloss coat
      const delta = v * (0.2 * Math.pow(shine, 1.5) * (1 - 0.6 * v) - 0.06 * depth);
      const o = x * 4;
      out[o] = out[o + 1] = out[o + 2] = 1;
      out[o + 3] = clamp(0.5 + delta * 2, 0, 1);
    }
    return { denoise: 0 };
  }

  const stops = profile.stops;
  const lumas = stops.map((s) => luma(s));

  // How brightly the shade is drawn: as the scene is lit, but no lighter than the
  // wearer's hair can carry (see BLACK_LIFT)
  // (Hair the camera has crushed to near-black is treated as a little brighter than it
  // reads, or the shade would barely show on it at all)
  const reach = (MAX_SLOPE * Math.max(src[MID_STOP], 0.035)) / (1 - BLACK_LIFT);
  const scale = Math.min(inputs.exposure, reach / lumas[MID_STOP]);
  const target = lumas.map((l) => l * scale);

  // Where each quantile of the wearer's hair should land, working out from the median
  const y: number[] = new Array(n).fill(0);
  y[MID_STOP] = target[MID_STOP];
  for (let i = MID_STOP + 1; i < n; i++) {
    const shadeRatio = target[i] / target[MID_STOP];
    const hairRatio = src[i] / src[MID_STOP];
    // Highlights stay close to the shade's own: this is what covers grey
    const want = target[MID_STOP] * shadeRatio * Math.sqrt(clamp(hairRatio / shadeRatio, 0.85, 1.3));
    const run = src[i] - src[i - 1];
    y[i] = y[i - 1] + clamp((want - y[i - 1]) / run, MIN_SLOPE, MAX_SLOPE) * run;
  }
  for (let i = MID_STOP - 1; i >= 0; i--) {
    const shadeRatio = target[i] / target[MID_STOP];
    const hairRatio = src[i] / src[MID_STOP];
    // Shadows follow the wearer's own depth more freely, so the head keeps its shape
    const want = target[MID_STOP] * shadeRatio * Math.pow(clamp(hairRatio / shadeRatio, 0.45, 1.25), 0.6);
    const run = src[i + 1] - src[i];
    y[i] = Math.max(0, y[i + 1] - clamp((y[i + 1] - want) / run, MIN_SLOPE, MAX_SLOPE) * run);
  }

  // How many times brighter the shade is than the wearer's hair, as 0 (no lighter) to 1 (8x or more).
  // Dark hair shows hard, bright glints. Stretched up to a light shade they would turn into
  // white blotches, so the lighter the shade is than the hair, the more the shine is held back.
  const lift = clamp((y[MID_STOP] / src[MID_STOP] - 2) / 6, 0, 1);

  const lowSlope = clamp(y[0] / src[0], MIN_SLOPE, MAX_SLOPE);
  const lastSlope = (y[n - 1] - y[n - 2]) / (src[n - 1] - src[n - 2]);
  const highSlope = clamp(lastSlope * 0.6, 0.15, 1.5) * (1 - 0.6 * lift);
  // Shine rolls off smoothly instead of clipping
  const peak = y[n - 1];
  const ceiling = Math.min(0.985, peak + (0.5 - 0.3 * lift) * (1 - peak) + 0.05 * (1 - lift));
  const shineFade = 0.75 - 0.35 * lift;

  const curve = new Float32Array(LUT_SIZE);
  for (let x = 0; x < LUT_SIZE; x++) {
    const v = x / (LUT_SIZE - 1);
    let f: number;
    if (v <= src[0]) {
      f = Math.max(0, y[0] - lowSlope * (src[0] - v));
    } else if (v >= src[n - 1]) {
      const over = highSlope * (v - src[n - 1]);
      const room = Math.max(ceiling - peak, 1e-3);
      f = peak + room * (1 - Math.exp(-over / room));
    } else {
      let i = 0;
      while (i < n - 2 && v > src[i + 1]) i++;
      f = y[i] + ((y[i + 1] - y[i]) * (v - src[i])) / (src[i + 1] - src[i]);
    }
    curve[x] = f;
  }

  // Round off the corners between segments so no tone step shows in the hair
  const smooth = new Float32Array(LUT_SIZE);
  for (let pass = 0; pass < 2; pass++) {
    for (let x = 0; x < LUT_SIZE; x++) {
      let sum = 0;
      for (let k = -4; k <= 4; k++) sum += curve[clamp(x + k, 0, LUT_SIZE - 1)];
      smooth[x] = sum / 9;
    }
    curve.set(smooth);
  }

  const tint = inputs.tint;
  const colour: Rgb = [0, 0, 0];
  for (let x = 0; x < LUT_SIZE; x++) {
    const lit = curve[x];
    // The shade's colour at this point of its shadow → highlight range
    shadeColourAt(stops, lumas, lit / scale, shineFade, colour);

    // Tinted by the scene's light, keeping its brightness on the curve
    let r = colour[0] * tint[0];
    let g = colour[1] * tint[1];
    let b = colour[2] * tint[2];
    const k = lit / Math.max(r * 0.299 + g * 0.587 + b * 0.114, 1e-4);
    r *= k;
    g *= k;
    b *= k;

    // Anything brighter than the screen can show rolls toward white, not a flat clip
    const max = Math.max(r, g, b);
    if (max > 1) {
      const keep = clamp((1 - lit) / Math.max(max - lit, 1e-4), 0, 1);
      r = lit + (r - lit) * keep;
      g = lit + (g - lit) * keep;
      b = lit + (b - lit) * keep;
    }

    const o = x * 4;
    out[o] = clamp(r, 0, 1);
    out[o + 1] = clamp(g, 0, 1);
    out[o + 2] = clamp(b, 0, 1);
    out[o + 3] = clamp(lit, 0, 1);
  }

  const midSlope = (y[MID_STOP + 1] - y[MID_STOP - 1]) / (src[MID_STOP + 1] - src[MID_STOP - 1]);
  return { denoise: clamp((midSlope - 1.4) / 2.2, 0, 0.7) };
}

/**
 * Light shades: 0–0.7, how grainy the wearer's hair is likely to be, from its median OKLab
 * lightness. Hair this dark (under about 0.2) carries more camera grain than strand detail,
 * and stretching it up to a light shade would make the grain plain.
 */
export const lightDenoise = (hairMedianL: number) => clamp((0.21 - hairMedianL) / 0.1, 0, 0.7);

/** OKLab a and b are stored in the light table as 0.5 + LIGHT_AB_SCALE × value (see lightShade) */
export const LIGHT_AB_SCALE = 5;

/**
 * Hue range (OKLab, radians) a light shade's tones are held to: golden blonde, clear of the
 * redder, peach hues of skin. The measured worn tones run 55–67°; their golden highlights
 * (No.7 reaches 67°) are kept, their reddest shadows lifted to 58°.
 */
const LIGHT_HUE_MIN = (58 * Math.PI) / 180;
const LIGHT_HUE_MAX = (67 * Math.PI) / 180;

/**
 * Light shades (No.7 and lighter), drawn by lightShade in hair-shaders.ts.
 *
 * The table is read with the OKLab lightness of the wearer's hair, slightly blurred (the
 * "base": the hair's light and shade without its strand detail). It answers:
 *  - R: where that lightness lands in the shade. The wearer's hair, measured at each of
 *    STOP_QUANTILES, is mapped onto the shade's worn tones at the same quantiles, so shadows,
 *    mids and highlights each go where real hair dyed this shade puts them. `lightLift` says
 *    how far they go (1 = all the way).
 *  - G, B: the shade's colour (OKLab a, b) at the lightness it lands on, read between its worn
 *    tones. Shadows come out deeper and warmer, highlights paler, as on real lightened hair,
 *    and the colour is never stronger than the worn tones have it.
 * The worn tones are lit as the wearer's scene is (exposure and light colour).
 */
function buildLightLut(profile: HairShadeProfile, inputs: ToneInputs, out: Float32Array) {
  const n = STOP_QUANTILES.length;
  const hairL = inputs.hairL!;
  const lightLift = clamp(inputs.lightLift ?? 0.7, 0, 1);

  // The worn tones, lit as the scene: the light's colour (keeping brightness) and its exposure
  // (the exposure is measured on gamma-encoded brightness, hence the power in linear light)
  const tint = inputs.tint;
  const tintY = 0.2126 * tint[0] + 0.7152 * tint[1] + 0.0722 * tint[2] || 1;
  const gain = Math.pow(inputs.exposure, 2.2);
  const worn = profile.stops.map((stop) => {
    const [L, a, b] = linearToOklab(stop.map((c, i) => (toLinear(c) * tint[i] * gain) / tintY));
    const hue = clamp(Math.atan2(b, a), LIGHT_HUE_MIN, LIGHT_HUE_MAX);
    const chroma = Math.hypot(a, b);
    return { L, a: chroma * Math.cos(hue), b: chroma * Math.sin(hue) };
  });

  // Where each quantile of the wearer's hair lands, the steps between them held to slopes that
  // keep detail without stretching camera noise
  const src: number[] = [];
  for (let i = 0; i < n; i++) {
    const v = clamp(hairL[i], 0.01, 0.99);
    src.push(i > 0 ? Math.max(v, src[i - 1] + 0.006) : v);
  }
  const want = src.map((v, i) => v + (worn[i].L - v) * lightLift);
  // Grainy dark hair is stretched less steeply (its spread of light and shade is mostly noise)
  const maxSlope = MAX_SLOPE * (1 - 0.5 * lightDenoise(src[MID_STOP]));
  const y: number[] = new Array(n).fill(0);
  y[MID_STOP] = want[MID_STOP];
  for (let i = MID_STOP + 1; i < n; i++) {
    const run = src[i] - src[i - 1];
    y[i] = y[i - 1] + clamp((want[i] - y[i - 1]) / run, MIN_SLOPE * 2, maxSlope) * run;
  }
  for (let i = MID_STOP - 1; i >= 0; i--) {
    const run = src[i + 1] - src[i];
    y[i] = y[i + 1] - clamp((y[i + 1] - want[i]) / run, MIN_SLOPE * 2, maxSlope) * run;
  }
  const lowSlope = clamp(y[0] / src[0], MIN_SLOPE * 2, maxSlope);
  // Shine above the brightest quantile carries on at the hair's own rate, rolling off below white
  const peak = y[n - 1];
  const ceiling = Math.min(0.97, peak + 0.6 * (1 - peak));

  const curve = new Float32Array(LUT_SIZE);
  for (let x = 0; x < LUT_SIZE; x++) {
    const v = x / (LUT_SIZE - 1);
    let f: number;
    if (v <= src[0]) {
      f = Math.max(0, y[0] - lowSlope * (src[0] - v));
    } else if (v >= src[n - 1]) {
      const room = Math.max(ceiling - peak, 1e-3);
      f = peak + room * (1 - Math.exp(-(v - src[n - 1]) / room));
    } else {
      let i = 0;
      while (i < n - 2 && v > src[i + 1]) i++;
      f = y[i] + ((y[i + 1] - y[i]) * (v - src[i])) / (src[i + 1] - src[i]);
    }
    curve[x] = f;
  }
  // Round off the corners between segments so no tone step shows in the hair
  const smooth = new Float32Array(LUT_SIZE);
  for (let pass = 0; pass < 2; pass++) {
    for (let x = 0; x < LUT_SIZE; x++) {
      let sum = 0;
      for (let k = -4; k <= 4; k++) sum += curve[clamp(x + k, 0, LUT_SIZE - 1)];
      smooth[x] = sum / 9;
    }
    curve.set(smooth);
  }

  const last = n - 1;
  for (let x = 0; x < LUT_SIZE; x++) {
    const L = curve[x];
    let a: number;
    let b: number;
    if (L <= worn[0].L) {
      // Below the deepest worn tone the colour fades with the light
      const k = L / Math.max(worn[0].L, 1e-3);
      a = worn[0].a * k;
      b = worn[0].b * k;
    } else if (L >= worn[last].L) {
      // Shine above the brightest worn tone grows paler toward the colour of the light
      const k = 1 - 0.5 * clamp((L - worn[last].L) / Math.max(1 - worn[last].L, 1e-3), 0, 1);
      a = worn[last].a * k;
      b = worn[last].b * k;
    } else {
      let i = 0;
      while (i < last - 1 && L > worn[i + 1].L) i++;
      const u = (L - worn[i].L) / Math.max(worn[i + 1].L - worn[i].L, 1e-6);
      a = worn[i].a + (worn[i + 1].a - worn[i].a) * u;
      b = worn[i].b + (worn[i + 1].b - worn[i].b) * u;
    }
    const o = x * 4;
    out[o] = clamp(L, 0, 1);
    out[o + 1] = clamp(0.5 + a * LIGHT_AB_SCALE, 0, 1);
    out[o + 2] = clamp(0.5 + b * LIGHT_AB_SCALE, 0, 1);
    out[o + 3] = 1;
  }
}

```

## `src/lib/ar/tuning.ts`

```ts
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
  { key: "chromaFloor", label: "Chroma floor", min: 0, max: 1, step: 0.01 },
  { key: "maskThreshold", label: "Mask threshold", min: 0.15, max: 0.6, step: 0.01 },
  { key: "guidedRadius", label: "Guided filter radius (px)", min: 4, max: 24, step: 1 },
  { key: "feather", label: "Matte feather (px)", min: 0, max: 16, step: 0.5 },
  { key: "lightLift", label: "Light shades: lift toward worn", min: 0, max: 1, step: 0.01 },
  { key: "lightStrength", label: "Light shades: strength", min: 0.5, max: 1, step: 0.01 },
  { key: "lightDetail", label: "Light shades: strand detail", min: 0.8, max: 1.6, step: 0.01 },
  { key: "lightPullBack", label: "Light shades: edge pull-back at skin", min: 0, max: 1, step: 0.01 },
];

```

