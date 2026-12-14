import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "@shared/index.js";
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

describe("Poller radio supplement", () => {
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

  it("publishes the filtered API feed when the radio returns 404", async () => {
    fetchSpy.mockImplementation(async (url: string) =>
      url.includes("localhost:8080")
        ? { ok: false, status: 404 }
        : {
            ok: true,
            json: async () => ({
              ac: [
                {
                  hex: "abc123",
                  t: "B738",
                  lat: DEFAULT_CONFIG.centerLat,
                  lon: DEFAULT_CONFIG.centerLon,
                },
                { hex: "def456", lat: 0, lon: 0 },
              ],
            }),
          },
    );
    const onSnapshot = vi.fn();
    const poller = new Poller(makeOpts({ source: "radio", onSnapshot }));
    poller.start();
    await vi.advanceTimersByTimeAsync(1000);
    const fetchedAt = poller.getStatus().lastOk;
    expect(fetchedAt).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(poller.getStatus().lastOk).toBe(fetchedAt);
    poller.stop();

    expect(onSnapshot).toHaveBeenLastCalledWith(expect.any(Number), [
      expect.objectContaining({ hex: "abc123", typeName: "Boeing 737-800" }),
    ]);
    expect(poller.getStatus()).toMatchObject({
      source: "radio",
      ok: true,
      count: 1,
      message: expect.stringMatching(/API fallback.*radio fetch failed: HTTP 404/),
    });
  });

  it("reports both errors when neither feed is available", async () => {
    fetchSpy.mockImplementation(async (url: string) => ({
      ok: false,
      status: url.includes("localhost:8080") ? 404 : 403,
    }));
    const poller = new Poller(makeOpts({ source: "radio" }));
    poller.start();
    await vi.advanceTimersByTimeAsync(1000);
    poller.stop();

    const status = poller.getStatus();
    expect(status.ok).toBe(false);
    expect(status.message).toContain("HTTP 404");
    expect(status.message).toContain("HTTP 403");
  });

  it("drops stale API aircraft from a healthy radio feed", async () => {
    let apiAvailable = true;
    fetchSpy.mockImplementation(async (url: string) => {
      if (url.includes("localhost:8080")) {
        return { ok: true, json: async () => ({ aircraft: [{ hex: "abc123" }] }) };
      }
      return apiAvailable
        ? { ok: true, json: async () => ({ ac: [{ hex: "def456" }] }) }
        : { ok: false, status: 403 };
    });
    const poller = new Poller(makeOpts({ source: "radio" }));
    poller.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(poller.getSnapshot().aircraft).toHaveLength(2);

    // Age the cache without running another supplement poll.
    vi.setSystemTime(Date.now() + 30_000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(poller.getSnapshot().aircraft).toMatchObject([{ hex: "abc123" }]);

    apiAvailable = false;
    await vi.advanceTimersByTimeAsync(3000);
    poller.stop();
    expect(poller.getSnapshot().aircraft).toMatchObject([{ hex: "abc123" }]);
    expect(poller.getStatus()).toMatchObject({
      ok: true,
      message: expect.stringMatching(/radio only.*HTTP 403/),
    });
  });

  it("stops publishing fallback positions after four slow API intervals", async () => {
    let apiAvailable = true;
    fetchSpy.mockImplementation(async (url: string) => {
      if (url.includes("localhost:8080")) return { ok: false, status: 404 };
      return apiAvailable
        ? { ok: true, json: async () => ({ ac: [{ hex: "abc123" }] }) }
        : { ok: false, status: 403 };
    });
    const onSnapshot = vi.fn();
    const poller = new Poller(makeOpts({ source: "radio", apiPollMs: 10_000, onSnapshot }));
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    apiAvailable = false;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(poller.getStatus()).toMatchObject({ ok: true, count: 1 });

    onSnapshot.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    poller.stop();
    expect(onSnapshot).not.toHaveBeenCalled();
    expect(poller.getStatus().ok).toBe(false);
  });
});
