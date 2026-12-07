// adsbdb.com enrichment: callsign -> route (origin/dest + airline) and
// hex -> aircraft type/registration. Cached aggressively and persisted to
// disk so a restart doesn't re-hammer the free API. One request per new key.

import { readFile } from "node:fs/promises";
import { atomicWriteFile } from "../atomic-write.js";

const API = "https://api.adsbdb.com/v0";

interface RouteInfo {
  airline?: string;
  origin?: string;
  destination?: string;
  originName?: string;
  destName?: string;
  originLat?: number;
  originLon?: number;
  destLat?: number;
  destLon?: number;
}
interface AircraftInfo {
  typeName?: string;
  registration?: string;
}
interface CacheEntry<T> {
  data: T | null; // null = looked up, not found (negative cache)
  at: number; // ms epoch
}

interface CacheFile {
  routes: Record<string, CacheEntry<RouteInfo>>;
  aircraft: Record<string, CacheEntry<AircraftInfo>>;
}

const MAX_CACHE_ENTRIES = 10_000;
const TRANSIENT_RETRY_MS = 5 * 60_000;
const FLUSH_INTERVAL_MS = 5 * 60_000;

export class RouteEnricher {
  private routes = new Map<string, CacheEntry<RouteInfo>>();
  private aircraft = new Map<string, CacheEntry<AircraftInfo>>();
  private inflight = new Map<string, Promise<void>>();
  private retryAfter = new Map<string, number>();
  private rateLimitedUntil = 0;
  private dirty = false;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private flushInFlight: Promise<void> | null = null;
  private ttlMs: number;

  constructor(
    private cachePath: string,
    ttlHours = 12,
  ) {
    this.ttlMs = ttlHours * 3600_000;
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.cachePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<CacheFile>;
      const now = Date.now();
      let pruned = 0;
      if (parsed.routes && typeof parsed.routes === "object") {
        for (const [k, v] of Object.entries(parsed.routes)) {
          if (!v || typeof v.at !== "number") continue;
          if (now - v.at >= this.ttlMs) {
            pruned++;
            continue;
          }
          this.routes.set(k, v);
        }
      }
      if (parsed.aircraft && typeof parsed.aircraft === "object") {
        for (const [k, v] of Object.entries(parsed.aircraft)) {
          if (!v || typeof v.at !== "number") continue;
          if (now - v.at >= this.ttlMs) {
            pruned++;
            continue;
          }
          this.aircraft.set(k, v);
        }
      }
      const beforeCap = this.routes.size + this.aircraft.size;
      this.evictOldest(this.routes);
      this.evictOldest(this.aircraft);
      if (pruned > 0 || this.routes.size + this.aircraft.size < beforeCap) {
        this.dirty = true;
      }
    } catch {
      // first run, no cache yet
    }
    // Persist periodically rather than on every write (and flush on shutdown).
    this.flushTimer = setInterval(() => void this.flush(), FLUSH_INTERVAL_MS);
    this.flushTimer.unref?.();
  }

  stop(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private pruneExpired<T>(map: Map<string, CacheEntry<T>>, now: number): number {
    let removed = 0;
    for (const [k, v] of map) {
      if (now - v.at >= this.ttlMs) {
        map.delete(k);
        removed++;
      }
    }
    return removed;
  }

  private evictOldest<T>(map: Map<string, CacheEntry<T>>): void {
    if (map.size <= MAX_CACHE_ENTRIES) return;
    const excess = map.size - MAX_CACHE_ENTRIES;
    let removed = 0;
    for (const k of map.keys()) {
      map.delete(k);
      if (++removed >= excess) break;
    }
  }

  private setCache<T>(map: Map<string, CacheEntry<T>>, key: string, entry: CacheEntry<T>): void {
    map.delete(key); // refresh insertion order
    map.set(key, entry);
    this.evictOldest(map);
  }

  private fresh<T>(e: CacheEntry<T> | undefined, now: number): boolean {
    return !!e && now - e.at < this.ttlMs;
  }

  /** Synchronous read of whatever is cached; kicks off a fetch if missing. */
  enrichSync(
    hex: string,
    callsign: string | undefined,
    now: number,
  ): { route?: RouteInfo; aircraft?: AircraftInfo } {
    const out: { route?: RouteInfo; aircraft?: AircraftInfo } = {};

    const ac = this.aircraft.get(hex);
    if (this.fresh(ac, now)) out.aircraft = ac!.data ?? undefined;
    else this.fetchAircraft(hex);

    if (callsign) {
      const cs = callsign.trim().toUpperCase();
      const r = this.routes.get(cs);
      if (this.fresh(r, now)) out.route = r!.data ?? undefined;
      else this.fetchRoute(cs);
    }
    return out;
  }

  private canFetch(key: string): boolean {
    if (this.inflight.has(key)) return false;
    const now = Date.now();
    if (now < this.rateLimitedUntil) return false;
    const until = this.retryAfter.get(key);
    if (until !== undefined) {
      if (now < until) return false;
      this.retryAfter.delete(key);
    }
    return true;
  }

  private noteTransient(key: string, status?: number): void {
    const now = Date.now();
    if (status === 429) {
      this.rateLimitedUntil = Math.max(this.rateLimitedUntil, now + TRANSIENT_RETRY_MS);
      return;
    }
    if (this.retryAfter.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.retryAfter.keys().next().value;
      if (oldest !== undefined) this.retryAfter.delete(oldest);
    }
    this.retryAfter.set(key, now + TRANSIENT_RETRY_MS);
  }

  private fetchRoute(cs: string): void {
    const key = "r:" + cs;
    if (!this.canFetch(key)) return;
    const p = (async () => {
      try {
        const res = await fetch(`${API}/callsign/${encodeURIComponent(cs)}`, {
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok && res.status !== 404) {
          // Transient 429/5xx: back off in memory without poisoning the 12 h cache.
          this.noteTransient(key, res.status);
          return;
        }
        let data: RouteInfo | null = null;
        if (res.ok) {
          const json: any = await res.json();
          const fr = json?.response?.flightroute;
          if (fr) {
            data = {
              airline: fr.airline?.name,
              origin: fr.origin?.iata_code ?? fr.origin?.icao_code,
              destination: fr.destination?.iata_code ?? fr.destination?.icao_code,
              originName: fr.origin?.municipality,
              destName: fr.destination?.municipality,
              originLat: fr.origin?.latitude,
              originLon: fr.origin?.longitude,
              destLat: fr.destination?.latitude,
              destLon: fr.destination?.longitude,
            };
          }
        }
        this.setCache(this.routes, cs, { data, at: Date.now() });
        this.dirty = true;
      } catch {
        this.noteTransient(key);
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
  }

  private fetchAircraft(hex: string): void {
    const key = "a:" + hex;
    if (!this.canFetch(key)) return;
    const p = (async () => {
      try {
        const res = await fetch(`${API}/aircraft/${encodeURIComponent(hex)}`, {
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok && res.status !== 404) {
          this.noteTransient(key, res.status);
          return;
        }
        let data: AircraftInfo | null = null;
        if (res.ok) {
          const json: any = await res.json();
          const a = json?.response?.aircraft;
          if (a) {
            data = {
              typeName: a.manufacturer && a.type ? `${a.manufacturer} ${a.type}` : a.type,
              registration: a.registration,
            };
          }
        }
        this.setCache(this.aircraft, hex, { data, at: Date.now() });
        this.dirty = true;
      } catch {
        this.noteTransient(key);
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
  }

  flush(): Promise<void> {
    if (this.flushInFlight) return this.flushInFlight;
    if (!this.dirty) return Promise.resolve();
    const run = (async () => {
      try {
        while (this.dirty) {
          this.dirty = false;
          const now = Date.now();
          this.pruneExpired(this.routes, now);
          this.pruneExpired(this.aircraft, now);
          for (const [k, until] of this.retryAfter) {
            if (now >= until) this.retryAfter.delete(k);
          }
          const payload = JSON.stringify({
            routes: Object.fromEntries(this.routes),
            aircraft: Object.fromEntries(this.aircraft),
          });
          try {
            await atomicWriteFile(this.cachePath, payload);
          } catch {
            this.dirty = true; // try again next tick
            break;
          }
        }
      } finally {
        this.flushInFlight = null;
      }
    })();
    this.flushInFlight = run;
    return run;
  }
}
