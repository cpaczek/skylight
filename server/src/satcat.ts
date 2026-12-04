// Fetches CelesTrak's official satellite category groupings (Starlink, GPS,
// weather, science, stations, etc.) plus the bulk SATCAT (launch date, owning
// country) for every cataloged object, merges them by NORAD ID, and caches
// the result on disk. Used to label a clicked satellite with real
// classification and launch info rather than guessing from its name.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const GROUPS: Record<string, string> = {
  "stations": "Space station",
  "starlink": "Starlink internet satellite",
  "oneweb": "OneWeb internet satellite",
  "gps-ops": "GPS navigation satellite",
  "glo-ops": "GLONASS navigation satellite",
  "galileo": "Galileo navigation satellite",
  "beidou": "BeiDou navigation satellite",
  "weather": "Weather satellite",
  "noaa": "Weather satellite",
  "goes": "Weather satellite",
  "science": "Science satellite",
  "geo": "Geostationary communications satellite",
  "intelsat": "Communications satellite",
  "ses": "Communications satellite",
  "amateur": "Amateur radio satellite",
  "military": "Military satellite",
};

/** OWNER codes are CelesTrak's own registry abbreviations, not ISO codes. */
const OWNER_NAMES: Record<string, string> = {
  US: "United States", CIS: "Russia / CIS", PRC: "China", ESA: "European Space Agency",
  JPN: "Japan", IND: "India", FR: "France", UK: "United Kingdom", CA: "Canada",
  ISRO: "India", ISS: "International", NATO: "NATO", SES: "Luxembourg",
  UAE: "United Arab Emirates", RASC: "Russia", SKOR: "South Korea",
};

export interface SatCatEntry {
  noradId: string;
  category: string;
  launchDate?: string;
  owner?: string;
}

function extractNoradId(line1: string): string | null {
  const m = line1.match(/^1\s+(\d+)/);
  return m ? m[1] : null;
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQ = false;
      } else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

export interface SatCatOptions {
  /** When provided and non-empty, only retain SATCAT entries for these NORAD
   *  IDs (e.g. the ~170 visual satellites in TleStore) instead of keeping all
   *  ~62,000 cataloged objects in server + browser RAM. */
  getAllowedIds?: () => Set<string>;
  /** Optional promise to await before the initial background refresh so cold
   *  boots already know the active NORAD IDs. */
  waitForIds?: () => Promise<void>;
}

export class SatCatStore {
  private entries = new Map<string, SatCatEntry>();
  private fetchedAt = 0;
  private ttlMs = 12 * 3600_000;

  constructor(
    private cachePath: string,
    private opts: SatCatOptions = {},
  ) {}

  private allowedIds(): Set<string> | null {
    const ids = this.opts.getAllowedIds?.();
    return ids && ids.size > 0 ? ids : null;
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.cachePath, "utf8");
      const parsed = JSON.parse(raw) as { at: number; entries: SatCatEntry[] };
      const allowed = this.allowedIds();
      const list = allowed
        ? (parsed.entries ?? []).filter((e) => allowed.has(e.noradId))
        : (parsed.entries ?? []);
      this.entries = new Map(list.map((e) => [e.noradId, e]));
      this.fetchedAt = parsed.at ?? 0;
    } catch {
      /* first run */
    }
    const startRefresh = () => {
      void this.refresh();
    };
    if (this.opts.waitForIds) {
      void this.opts.waitForIds().then(startRefresh, startRefresh);
    } else {
      startRefresh();
    }
    setInterval(() => void this.refresh(), 6 * 3600_000).unref?.();
  }

  async get(): Promise<SatCatEntry[]> {
    if (this.entries.size === 0 || Date.now() - this.fetchedAt > this.ttlMs) {
      await this.refresh();
    }
    return [...this.entries.values()];
  }

  private async fetchCategories(allowed: Set<string> | null): Promise<Map<string, string> | null> {
    const byId = new Map<string, string>();
    let anySuccess = false;
    for (const [group, label] of Object.entries(GROUPS)) {
      try {
        const url = `https://celestrak.org/NORAD/elements/gp.php?GROUP=${group}&FORMAT=tle`;
        const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) continue;
        const text = await res.text();
        let pos = 0;
        while (pos < text.length) {
          let nl = text.indexOf("\n", pos);
          if (nl < 0) nl = text.length;
          let end = nl;
          if (end > pos && text.charCodeAt(end - 1) === 13) end--;
          if (end - pos > 2 && text.charCodeAt(pos) === 49 && text.charCodeAt(pos + 1) === 32) {
            const id = extractNoradId(text.slice(pos, end));
            if (id && (!allowed || allowed.has(id)) && !byId.has(id)) byId.set(id, label);
          }
          pos = nl + 1;
        }
        anySuccess = true;
      } catch {
        /* skip this group */
      }
    }
    return anySuccess ? byId : null;
  }

  private async fetchLaunchInfo(
    allowed: Set<string> | null,
  ): Promise<Map<string, { launchDate?: string; owner?: string }> | null> {
    try {
      const res = await fetch("https://celestrak.org/pub/satcat.csv", {
        signal: AbortSignal.timeout(30000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      let nl = text.indexOf("\n");
      if (nl < 0) return null;
      const header = parseCsvLine(text.slice(0, nl).trimEnd());
      const cId = header.indexOf("NORAD_CAT_ID");
      const cOwner = header.indexOf("OWNER");
      const cLaunch = header.indexOf("LAUNCH_DATE");
      if (cId < 0) return null;

      const out = new Map<string, { launchDate?: string; owner?: string }>();
      let pos = nl + 1;
      while (pos < text.length) {
        nl = text.indexOf("\n", pos);
        if (nl < 0) nl = text.length;
        let end = nl;
        if (end > pos && text.charCodeAt(end - 1) === 13) end--;
        if (end > pos) {
          const r = parseCsvLine(text.slice(pos, end));
          const id = r[cId];
          if (id && (!allowed || allowed.has(id))) {
            const ownerCode = cOwner >= 0 ? r[cOwner] : undefined;
            out.set(id, {
              launchDate: cLaunch >= 0 && r[cLaunch] ? r[cLaunch] : undefined,
              owner: ownerCode ? OWNER_NAMES[ownerCode] ?? ownerCode : undefined,
            });
          }
        }
        pos = nl + 1;
      }
      return out;
    } catch (e) {
      console.error("[satcat] bulk SATCAT download failed:", e instanceof Error ? e.message : e);
      return null;
    }
  }

  private async refresh(): Promise<void> {
    const allowed = this.allowedIds();
    const [categories, launchInfo] = await Promise.all([
      this.fetchCategories(allowed),
      this.fetchLaunchInfo(allowed),
    ]);
    if (!categories && !launchInfo) {
      console.error("[satcat] refresh failed entirely (using cache)");
      return;
    }

    const merged = new Map<string, SatCatEntry>();
    const ids = new Set<string>([
      ...(categories?.keys() ?? []),
      ...(launchInfo?.keys() ?? []),
    ]);
    for (const id of ids) {
      if (allowed && !allowed.has(id)) continue;
      const prev = this.entries.get(id);
      merged.set(id, {
        noradId: id,
        category: categories?.get(id) ?? prev?.category ?? "Satellite",
        launchDate: launchInfo?.get(id)?.launchDate ?? prev?.launchDate,
        owner: launchInfo?.get(id)?.owner ?? prev?.owner,
      });
    }

    this.entries = merged;
    this.fetchedAt = Date.now();
    const entries = [...merged.values()];
    await mkdir(dirname(this.cachePath), { recursive: true });
    await writeFile(this.cachePath, JSON.stringify({ at: this.fetchedAt, entries }), "utf8");
    console.log(`[satcat] refreshed ${entries.length} satellites (categories + launch info)`);
  }
}