import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "@shared/index.js";
import { ConfigStore, ConfigValidationError } from "../src/config-store.js";
import { Poller, type PollerOptions } from "../src/datasource.js";
import type { RouteEnricher } from "../src/enrich/routes.js";

// Regression test for #15: when the API is the *primary* source, the supplement
// timer must not also poll it — the double request rate trips the aggregator's
// rate limit and makes aircraft flicker out and back.

const stubEnricher = { enrichSync: () => ({}) } as unknown as RouteEnricher;

function makeOpts(over: Partial<PollerOptions>): PollerOptions {
  return {
    source: "api",
    pollMs: 1000,
    supplementApi: true,
    apiPollMs: 4000,
    getConfig: () => DEFAULT_CONFIG,
    enricher: stubEnricher,
    onSnapshot: () => {},
    onStatus: () => {},
    ...over,
  };
}

describe("Poller supplement-timer lifecycle (#15)", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchSpy = vi.fn(async () => ({
      ok: true,
      json: async () => ({ aircraft: [] }),
    }));
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("does not double-poll when the API is the primary source", async () => {
    const poller = new Poller(makeOpts({ source: "api" }));
    poller.start();
    await vi.advanceTimersByTimeAsync(4100); // 4 primary ticks, 0 supplement ticks
    poller.stop();
    // The api source is polled every other tick (0s, 2s, 4s) = 3; a stray
    // supplement timer would add more.
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("runs the supplement timer only while radio is primary", async () => {
    const poller = new Poller(makeOpts({ source: "radio" }));
    poller.start();
    await vi.advanceTimersByTimeAsync(0); // flush immediate radio + supplement polls
    const afterStart = fetchSpy.mock.calls.length;
    expect(afterStart).toBeGreaterThanOrEqual(2); // radio tick + supplement refresh

    // Switching to API should tear the supplement timer down.
    poller.setSource("api");
    fetchSpy.mockClear();
    await vi.advanceTimersByTimeAsync(4100);
    poller.stop();
    // Primary api polls at 1s and 3s over 4100ms; a live supplement timer
    // would add 1 more at 4s.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe("direct file:// radioUrl support", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("validates local file://*.json for radioUrl while keeping apiUrl HTTP-only", () => {
    const store = new ConfigStore("/nonexistent/config.json");
    expect(
      store.patch({ radioUrl: "file:///run/dump1090-fa/aircraft.json" }).radioUrl,
    ).toBe("file:///run/dump1090-fa/aircraft.json");
    expect(() => store.patch({ radioUrl: "file:///etc/passwd" })).toThrow(ConfigValidationError);
    expect(() => store.patch({ radioUrl: "file:///run/../etc/secret.json" })).toThrow(
      ConfigValidationError,
    );
    expect(() => store.patch({ apiUrl: "file:///tmp/api.json" })).toThrow(ConfigValidationError);
  });

  it("reads aircraft.json directly from disk without HTTP fetch and reports ENOENT cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "skylight-radio-"));
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const jsonPath = join(dir, "aircraft.json");
      writeFileSync(
        jsonPath,
        JSON.stringify({
          now: Date.now() / 1000,
          aircraft: [{ hex: "abc123", flight: "UAL1 ", lat: 42.2, lon: -89.1, alt_baro: 12000 }],
        }),
      );
      const fileUrl = pathToFileURL(jsonPath).href;
      let snapCount = 0;
      let lastStatus: { ok: boolean; count: number; message?: string } | null = null;
      const poller = new Poller(
        makeOpts({
          source: "radio",
          supplementApi: false,
          getConfig: () => ({ ...DEFAULT_CONFIG, radioUrl: fileUrl }),
          onSnapshot: (_now, list) => {
            snapCount = list.length;
          },
          onStatus: (s) => {
            lastStatus = s;
          },
        }),
      );
      await (poller as unknown as { tick: () => Promise<void> }).tick();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(snapCount).toBe(1);
      expect(lastStatus?.ok).toBe(true);
      expect(lastStatus?.count).toBe(1);

      const missingUrl = pathToFileURL(join(dir, "missing.json")).href;
      const missingPoller = new Poller(
        makeOpts({
          source: "radio",
          supplementApi: false,
          getConfig: () => ({ ...DEFAULT_CONFIG, radioUrl: missingUrl }),
          onStatus: (s) => {
            lastStatus = s;
          },
        }),
      );
      await (missingPoller as unknown as { tick: () => Promise<void> }).tick();
      expect(lastStatus?.ok).toBe(false);
      expect(lastStatus?.message).toContain("file not found");
      expect(lastStatus?.message).toContain("missing.json");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
