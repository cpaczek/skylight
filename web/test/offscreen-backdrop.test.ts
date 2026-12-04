import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "@shared/index.js";
import { Renderer } from "../src/display/renderer.js";

describe("Renderer offscreen static backdrop cache", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders static backdrop once across frames and rebuilds only on invalidation", () => {
    vi.stubGlobal("window", { devicePixelRatio: 1 });
    let clockMs = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => clockMs);

    let bgFillRects = 0;
    let mainDrawImages = 0;
    const makeTrackingCtx = (onFillRect?: () => void, onDrawImage?: () => void) =>
      new Proxy(
        {
          measureText: (t: string) => ({ width: t.length * 7 }),
          fillRect: () => onFillRect?.(),
          drawImage: () => onDrawImage?.(),
          createLinearGradient: () => ({ addColorStop: () => {} }),
          createRadialGradient: () => ({ addColorStop: () => {} }),
        },
        {
          get(target, prop) {
            if (prop in target) return (target as Record<string | symbol, unknown>)[prop];
            return () => {};
          },
          set(target, prop, value) {
            (target as Record<string | symbol, unknown>)[prop] = value;
            return true;
          },
        },
      );

    const bgCtx = makeTrackingCtx(() => {
      bgFillRects++;
    });
    vi.stubGlobal("document", {
      createElement: () => ({ width: 0, height: 0, getContext: () => bgCtx }),
    });

    const mainCtx = makeTrackingCtx(undefined, () => {
      mainDrawImages++;
    });
    const canvas = {
      clientWidth: 1000,
      clientHeight: 1000,
      width: 1000,
      height: 1000,
      getContext: () => mainCtx,
    } as unknown as HTMLCanvasElement;

    let cfg = {
      ...DEFAULT_CONFIG,
      showStars: true,
      showPlanets: true,
      showSatellites: false,
      rangeRings: true,
      compass: true,
    };
    const r = new Renderer(canvas, () => cfg);

    // 5 consecutive frames within the 10 s static-sky window should render the
    // offscreen backdrop once and blit it 5 times.
    for (let i = 0; i < 5; i++) {
      clockMs += 100;
      (r as unknown as { draw: () => void }).draw();
    }
    expect(bgFillRects).toBe(1);
    expect(mainDrawImages).toBe(5);

    // Changing a backdrop config knob invalidates and redraws the offscreen cache.
    cfg = { ...cfg, radiusMiles: cfg.radiusMiles + 5 };
    clockMs += 100;
    (r as unknown as { draw: () => void }).draw();
    expect(bgFillRects).toBe(2);
    expect(mainDrawImages).toBe(6);

    // Advancing past the 10 s static sky refresh window also triggers a rebuild.
    clockMs += 10_500;
    (r as unknown as { draw: () => void }).draw();
    expect(bgFillRects).toBe(3);
    expect(mainDrawImages).toBe(7);

    r.stop();
  });
});
