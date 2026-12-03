import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, type Aircraft } from "@shared/index.js";
import { Renderer, labelLines } from "../src/display/renderer.js";

function makeStubCanvas() {
  const textDraws: { text: string; x: number; y: number }[] = [];
  const ctx = new Proxy(
    {
      measureText: (t: string) => ({ width: t.length * 7 }),
      fillText: (text: string, x: number, y: number) => textDraws.push({ text, x, y }),
      strokeText: () => {},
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
  const canvas = {
    clientWidth: 1000,
    clientHeight: 1000,
    width: 1000,
    height: 1000,
    getContext: () => ctx,
  } as unknown as HTMLCanvasElement;
  return { canvas, textDraws };
}

describe("Renderer reconnect hold, background pruning, and label alignment", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("holds tracks across WS reconnect until the first fresh snapshot arrives", () => {
    vi.stubGlobal("window", { devicePixelRatio: 1 });
    let clockMs = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => clockMs);

    const { canvas } = makeStubCanvas();
    const cfg = { ...DEFAULT_CONFIG, staleSec: 20, showStars: false, showPlanets: false, showSatellites: false };
    const r = new Renderer(canvas, () => cfg);
    const ac: Aircraft = {
      hex: "a622bc",
      flight: "UAL123",
      lat: cfg.centerLat + 0.02,
      lon: cfg.centerLon,
      altBaro: 8000,
      gs: 250,
      track: 90,
    };

    r.update([ac]);
    clockMs += 5_000;
    (r as unknown as { draw: () => void }).draw();
    expect(r.getPickable("a622bc")).not.toBeNull();

    // Simulate a 30s WS drop (> staleSec = 20s), then WS onopen before snapshot.
    r.setSourceOk(false);
    clockMs += 30_000;
    r.setSourceOk(true);
    (r as unknown as { draw: () => void }).draw();
    expect(r.getPickable("a622bc")).not.toBeNull();
  });

  it("prunes expired tracks inside update() even when rAF draw() is paused", () => {
    vi.stubGlobal("window", { devicePixelRatio: 1 });
    let clockMs = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => clockMs);

    const { canvas } = makeStubCanvas();
    const r = new Renderer(canvas, () => DEFAULT_CONFIG);
    r.update([{ hex: "dead01", lat: DEFAULT_CONFIG.centerLat, lon: DEFAULT_CONFIG.centerLon, altBaro: 5000 }]);
    expect((r as unknown as { tracks: Map<string, unknown> }).tracks.has("dead01")).toBe(true);

    clockMs += 95_000; // > max(staleSec, 90)s
    r.update([]);
    expect((r as unknown as { tracks: Map<string, unknown> }).tracks.has("dead01")).toBe(false);
  });

  it("draws line 0 at the top of its placed collision box and formats cached local time", () => {
    vi.stubGlobal("window", { devicePixelRatio: 1 });
    let clockMs = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => clockMs);

    const { canvas, textDraws } = makeStubCanvas();
    const cfg = {
      ...DEFAULT_CONFIG,
      showStars: false,
      showPlanets: false,
      showSatellites: false,
      showAirport: false,
      compass: false,
      rangeRings: false,
    };
    const r = new Renderer(canvas, () => cfg);
    const ac: Aircraft = {
      hex: "a622bc",
      flight: "UAL123",
      lat: cfg.centerLat,
      lon: cfg.centerLon,
      altBaro: 10000,
      gs: 300,
      track: 90,
      origin: "SFO",
      destination: "JFK",
      destLat: 40.6413,
      destLon: -73.7781,
    };

    const lines = labelLines(cfg, ac);
    expect(lines.some((l) => /^\d{2}:\d{2} local/.test(l.text))).toBe(true);

    r.update([ac]);
    clockMs += 2_000;
    (r as unknown as { draw: () => void }).draw();

    const boxes = (r as unknown as { placedBoxes: { x: number; y: number; w: number; h: number }[] }).placedBoxes;
    const titleDraw = textDraws.find((d) => d.text === "UAL123");
    expect(boxes.length).toBe(1);
    expect(titleDraw).toBeDefined();
    expect(titleDraw!.y).toBe(boxes[0].y);
  });
});
