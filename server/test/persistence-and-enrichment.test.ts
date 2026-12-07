import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookupCity } from "../src/airports.js";
import { ConfigStore } from "../src/config-store.js";
import { RouteEnricher } from "../src/enrich/routes.js";

describe("RouteEnricher and ConfigStore persistence", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  it("backs off on HTTP 429 in memory without poisoning the 12h disk cache, then caches 200", async () => {
    const dir = await mkdtemp(join(tmpdir(), "skylight-routes-"));
    dirs.push(dir);
    const cachePath = join(dir, "route-cache.json");

    let calls = 0;
    let status = 429;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        calls++;
        if (status !== 200) return new Response("rate limited", { status });
        const u = String(input);
        if (u.includes("/callsign/")) {
          return Response.json({
            response: {
              flightroute: {
                airline: { name: "United Airlines" },
                origin: { iata_code: "SFO", municipality: "San Francisco" },
                destination: { iata_code: "JFK", municipality: "New York" },
              },
            },
          });
        }
        return Response.json({ response: { aircraft: { manufacturer: "Boeing", type: "737-900", registration: "N12345" } } });
      }),
    );

    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const enricher = new RouteEnricher(cachePath, 12);
    await enricher.load();

    // First tick hits 429 -> backs off globally without marking cache dirty.
    enricher.enrichSync("a622bc", "UAL123", now);
    await new Promise((r) => setTimeout(r, 20));
    const firstCalls = calls;
    expect(firstCalls).toBeGreaterThanOrEqual(1);

    // Next 1 Hz ticks inside the 5-minute cooldown do NOT re-hammer the API.
    now += 1_000;
    enricher.enrichSync("a622bc", "UAL123", now);
    enricher.enrichSync("bb1122", "DAL456", now);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(firstCalls);

    await enricher.flush();
    await expect(readFile(cachePath, "utf8")).rejects.toThrow();

    // After 5 minutes, API recovers -> routes resolve and persist atomically.
    now += 5 * 60_000 + 1_000;
    status = 200;
    enricher.enrichSync("a622bc", "UAL123", now);
    await new Promise((r) => setTimeout(r, 20));
    const got = enricher.enrichSync("a622bc", "UAL123", now);
    expect(got.route?.destination).toBe("JFK");
    expect(got.aircraft?.registration).toBe("N12345");

    await enricher.flush();
    enricher.stop();
    const persisted = JSON.parse(await readFile(cachePath, "utf8"));
    expect(persisted.routes.UAL123.data.destination).toBe("JFK");
  });

  it("prunes expired RouteEnricher entries on load and flush to keep route-cache bounded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "skylight-routes-prune-"));
    dirs.push(dir);
    const cachePath = join(dir, "route-cache.json");

    let now = 20 * 3600_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    await writeFile(
      cachePath,
      JSON.stringify({
        routes: {
          OLD1: { data: { origin: "LAX", destination: "JFK" }, at: now - 15 * 3600_000 },
          NEW1: { data: { origin: "SFO", destination: "SEA" }, at: now - 1 * 3600_000 },
        },
        aircraft: {
          aaaaaa: { data: { typeName: "Boeing 737" }, at: now - 15 * 3600_000 },
          bbbbbb: { data: { typeName: "Airbus A320" }, at: now - 1 * 3600_000 },
        },
      }),
      "utf8",
    );

    const enricher = new RouteEnricher(cachePath, 12);
    await enricher.load();
    await enricher.flush();
    const afterLoad = JSON.parse(await readFile(cachePath, "utf8"));
    expect(Object.keys(afterLoad.routes)).toEqual(["NEW1"]);
    expect(Object.keys(afterLoad.aircraft)).toEqual(["bbbbbb"]);

    now += 12 * 3600_000;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/callsign/")) {
          return Response.json({
            response: { flightroute: { origin: { iata_code: "ORD" }, destination: { iata_code: "BOS" } } },
          });
        }
        return Response.json({ response: { aircraft: { manufacturer: "Boeing", type: "787" } } });
      }),
    );
    enricher.enrichSync("cccccc", "FRESH2", now);
    await new Promise((r) => setTimeout(r, 20));
    await enricher.flush();
    enricher.stop();

    const afterAdvance = JSON.parse(await readFile(cachePath, "utf8"));
    expect(Object.keys(afterAdvance.routes)).toEqual(["FRESH2"]);
    expect(Object.keys(afterAdvance.aircraft)).toEqual(["cccccc"]);
  });

  it("serializes rapid ConfigStore patches and flushes the latest snapshot atomically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "skylight-cfg-"));
    dirs.push(dir);
    const cfgPath = join(dir, "config.json");

    const store = new ConfigStore(cfgPath);
    await store.load();
    store.patch({ radiusMiles: 12 });
    store.patch({ radiusMiles: 25 });
    store.patch({ radiusMiles: 42 });
    await store.flush();

    const saved = JSON.parse(await readFile(cfgPath, "utf8"));
    expect(saved.radiusMiles).toBe(42);
  });

  it("caches resolved airport cities across raw CSV idle eviction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "skylight-airports-"));
    dirs.push(dir);
    const csvDir = join(dir, "ourairports");
    await mkdir(csvDir, { recursive: true });
    await writeFile(
      join(csvDir, "airports.csv"),
      'ident,name,latitude_deg,longitude_deg,municipality,icao_code,iata_code\nKSFO,"San Francisco International",37.62,-122.38,"San Francisco",KSFO,SFO\n',
      "utf8",
    );

    expect(await lookupCity("SFO", dir)).toBe("San Francisco");
    await rm(join(csvDir, "airports.csv"));
    expect(await lookupCity("SFO", dir)).toBe("San Francisco");
  });
});
