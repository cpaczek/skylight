import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SatCatStore } from "../src/satcat.js";
import { TleStore } from "../src/tle.js";

describe("SatCatStore active TLE filtering", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  it("filters SatCatStore to active TleStore NORAD IDs on refresh and legacy cache load", async () => {
    const dir = await mkdtemp(join(tmpdir(), "skylight-satcat-"));
    dirs.push(dir);
    const tlePath = join(dir, "tle-cache.json");
    const satCatPath = join(dir, "satcat-cache.json");

    await writeFile(
      satCatPath,
      JSON.stringify({
        at: Date.now(),
        entries: [
          { noradId: "25544", category: "Space station" },
          { noradId: "99999", category: "Satellite" },
        ],
      }),
      "utf8",
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.includes("GROUP=visual")) {
          return new Response(
            "ISS (ZARYA)\n1 25544U 98067A   26338.50000000  .00016717  00000-0  10270-3 0  9001\n2 25544  51.6400 208.9163 0006317  69.9862  25.2906 15.54225995 12345\n",
            { status: 200 },
          );
        }
        if (u.includes("GROUP=stations")) {
          return new Response(
            "ISS (ZARYA)\n1 25544U 98067A   26338.50000000  .00016717  00000-0  10270-3 0  9001\n2 25544  51.6400 208.9163 0006317  69.9862  25.2906 15.54225995 12345\nOTHER\n1 88888U 98067A   26338.50000000  .00016717  00000-0  10270-3 0  9001\n2 88888  51.6400 208.9163 0006317  69.9862  25.2906 15.54225995 12345\n",
            { status: 200 },
          );
        }
        if (u.includes("satcat.csv")) {
          return new Response(
            "OBJECT_NAME,OBJECT_ID,NORAD_CAT_ID,OWNER,LAUNCH_DATE\nISS,1998-067A,25544,ISS,1998-11-20\nDEBRIS,1999-001A,88888,US,1999-01-01\nDEBRIS2,2000-001A,99999,US,2000-01-01\n",
            { status: 200 },
          );
        }
        return new Response("", { status: 200 });
      }),
    );

    const tleStore = new TleStore(tlePath);
    await tleStore.load();
    await tleStore.ready();
    expect([...tleStore.getNoradIds()]).toEqual(["25544"]);

    const satCatStore = new SatCatStore(satCatPath, {
      getAllowedIds: () => tleStore.getNoradIds(),
      waitForIds: () => tleStore.ready(),
    });
    await satCatStore.load();
    await new Promise((r) => setTimeout(r, 30));
    const entries = await satCatStore.get();

    expect(entries).toEqual([
      {
        noradId: "25544",
        category: "Space station",
        launchDate: "1998-11-20",
        owner: "International",
      },
    ]);
    const persisted = JSON.parse(await readFile(satCatPath, "utf8"));
    expect(persisted.entries).toHaveLength(1);
    expect(persisted.entries[0].noradId).toBe("25544");
  });
});
