// Data acquisition: poll the active source (radio | api), normalize records
// into our Aircraft shape, enrich them, and emit snapshots. dump1090-fa and the
// ADS-B aggregators (adsb.lol, adsb.fi, airplanes.live) all speak the readsb
// JSON schema, so one normalizer covers every source.

import type { Aircraft, Config, DataSource } from "@shared/index.js";
import type { SourceStatus } from "@shared/index.js";
import { NM_PER_MILE, llToMeters, metersToMiles, rangeMeters } from "@shared/index.js";
import { lookupAirline, lookupType } from "./enrich/tables.js";
import type { RouteEnricher } from "./enrich/routes.js";
import { checkRoute, type RouteFields } from "./enrich/route-check.js";
import { SFO_AIRPORT } from "@shared/index.js";

/** Raw readsb-style aircraft record (subset we use). */
interface RawAircraft {
  hex?: string;
  flight?: string;
  lat?: number;
  lon?: number;
  alt_baro?: number | "ground";
  alt_geom?: number;
  gs?: number;
  track?: number;
  baro_rate?: number;
  geom_rate?: number;
  squawk?: string;
  category?: string;
  r?: string;
  t?: string;
  seen?: number;
  seen_pos?: number;
  rssi?: number;
}

/**
 * `jsonAgeSec`: how old the source document was when we read it (readsb
 * writes `now`; dump1090 rewrites the file on an interval, so a poll can land
 * up to a full interval after the write). Folded into both ages so the
 * tracker's dead-reckoning sees the true latency, not just the file's view.
 */
export function normalize(raw: RawAircraft, ts: number, jsonAgeSec = 0): Aircraft | null {
  if (!raw.hex) return null;
  const onGround = raw.alt_baro === "ground";
  return {
    hex: raw.hex,
    flight: raw.flight?.trim() || undefined,
    lat: raw.lat,
    lon: raw.lon,
    altBaro: onGround ? null : (raw.alt_baro as number | undefined) ?? null,
    altGeom: raw.alt_geom ?? null,
    gs: raw.gs,
    track: raw.track,
    // Vertical rate: barometric, else geometric (GNSS). Some transponders
    // send only geom_rate (2 of 28 aircraft on 2026-10-15) — a departure
    // whose baro_rate stopped mid-climb read as level and lost its
    // departure priority (UAL44: 11 s into the climb, camera handed back).
    baroRate: raw.baro_rate ?? raw.geom_rate ?? null,
    squawk: raw.squawk,
    category: raw.category,
    onGround,
    registration: raw.r,
    typeCode: raw.t,
    seen: raw.seen != null ? raw.seen + jsonAgeSec : undefined,
    seenPos: raw.seen_pos != null ? raw.seen_pos + jsonAgeSec : undefined,
    rssi: raw.rssi,
    ts,
  };
}

/**
 * Aggregators want to know who is calling. adsb.lol answers 403 to anything
 * without a descriptive User-Agent — including Node's default — so this is not
 * just courtesy, it's the difference between the api source working and not.
 * (Same ask Nominatim makes of the geocoder.)
 */
export const API_USER_AGENT = "skylight/0.1 (+https://github.com/cpaczek/skylight)";

/** A non-2xx response, carrying the status so callers can branch on it rather
 *  than parse a message. */
class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
    this.name = "HttpError";
  }
}

async function fetchJson(url: string): Promise<any> {
  const res = await fetch(url, {
    headers: { "User-Agent": API_USER_AGENT },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new HttpError(res.status);
  return res.json();
}

/**
 * Turn a fetch failure into something a human can act on. "source fetch
 * failed" alone is useless when the real problem is a Docker container that
 * can't resolve a sibling's hostname or an API rate limit (#24, #32).
 */
function describeFetchError(e: unknown, source: DataSource): string {
  if (!(e instanceof Error)) return "fetch failed";
  if (e.name === "TimeoutError" || e.name === "AbortError") return "timeout after 5s";
  // An aggregator that goes feeder-only answers 401/403 forever, and the status
  // code alone reads like a bug in Skylight. Name the knob instead — this is
  // how airplanes.live stranded every no-radio install (#66).
  if (source === "api" && e instanceof HttpError && (e.status === 401 || e.status === 403)) {
    return (
      `${e.message} — the aggregator refused the request; it likely serves ` +
      "feeders only now, so try a different API URL"
    );
  }
  const code: string | undefined =
    (e.cause as { code?: string } | undefined)?.code ?? (e as { code?: string }).code;
  switch (code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "DNS lookup failed";
    case "ECONNREFUSED":
      return "connection refused";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "host unreachable";
    case "ETIMEDOUT":
      return "connect timeout";
    case "ECONNRESET":
      return "connection reset";
  }
  if (code) return code;
  return e.message || "fetch failed";
}

/** Hold off the API after an HTTP 429 — hammering through a rate limit just
 *  extends it (the freeze/vanish/reappear cycle in #24). */
const RATE_LIMIT_BACKOFF_MS = 15_000;

/**
 * Never ask an aggregator for the feed more often than this, whatever the
 * radio poll rate is. adsb.fi documents 1 request/second per IP and adsb.lol's
 * dynamic limit is tighter still: polled at the 1s radio rate, with the ground
 * panel on top, both answered 429 to the request after each success, and the
 * 15s backoff then left the display with one fix every ~16s (#66). The
 * renderer interpolates between fixes, so 2s still draws smoothly.
 */
export const API_MIN_POLL_MS = 2000;
/** setInterval fires a few ms either side of its period; without slack a tick
 *  landing at 1999ms would skip and stretch the cadence to 3s. */
const TIMER_SLACK_MS = 100;

/** Smallest gap between any two requests to the aggregator. */
const AGGREGATOR_MIN_GAP_MS = 1100;

/**
 * Hands out aggregator request slots at least AGGREGATOR_MIN_GAP_MS apart.
 * The feed, the radio supplement and the SFO ground panel run on independent
 * timers but share one per-IP rate limit, so two of them landing in the same
 * second gets one refused — and when the loser is the feed, that is a 15s
 * hole in the display.
 */
export class AggregatorGate {
  private nextSlotAt = 0;

  async wait(): Promise<void> {
    const now = Date.now();
    // Clamp runaway future reservation drift if callers pile up.
    if (this.nextSlotAt > now + 30_000) this.nextSlotAt = now + 30_000;
    const at = Math.max(now, this.nextSlotAt);
    this.nextSlotAt = at + AGGREGATOR_MIN_GAP_MS;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  }
}

/**
 * Fill an aggregator URL template from a location and radius. Providers differ
 * in path shape — adsb.lol takes /v2/point/{lat}/{lon}/{r}, adsb.fi takes
 * /lat/{lat}/lon/{lon}/dist/{r} — so the whole URL is the unit of config.
 */
export function buildPointUrl(
  template: string,
  lat: number,
  lon: number,
  radiusNm: number,
): string {
  return template
    .replace("{lat}", String(lat))
    .replace("{lon}", String(lon))
    .replace("{r}", String(radiusNm));
}

export interface PollerOptions {
  source: DataSource;
  pollMs: number;
  /** When source is "radio", also poll the API and merge (keeps landing
   *  aircraft alive when local ADS-B drops them). */
  supplementApi: boolean;
  /** API poll cadence when supplementing (slower, to respect rate limits). */
  apiPollMs: number;
  /** Shared with anything else that calls the aggregator (the SFO ground
   *  panel); defaults to a gate of its own. */
  gate?: AggregatorGate;
  getConfig: () => Config;
  enricher: RouteEnricher;
  onSnapshot: (now: number, aircraft: Aircraft[]) => void;
  onStatus: (status: SourceStatus) => void;
}

/**
 * Merge a primary (radio) list with a secondary (API) list by hex, preferring
 * whichever fix is fresher. Radio is biased a couple seconds so it wins while
 * it's tracking; the API takes over only once the radio fix goes stale.
 */
function mergeSources(radio: Aircraft[], api: Aircraft[]): Aircraft[] {
  const byHex = new Map<string, Aircraft>();
  for (const a of api) byHex.set(a.hex, a);
  for (const r of radio) {
    const existing = byHex.get(r.hex);
    if (!existing) {
      byHex.set(r.hex, r);
      continue;
    }
    const rSeen = (r.seen ?? 0) - 2; // bias toward the local radio
    const aSeen = existing.seen ?? 999;
    byHex.set(r.hex, rSeen <= aSeen ? r : existing);
  }
  return [...byHex.values()];
}

/** Enrichment we've resolved for an aircraft, kept sticky for its session. */
interface StickyEnrichment {
  typeName?: string;
  airline?: string;
  origin?: string;
  destination?: string;
  registration?: string;
  originName?: string;
  destName?: string;
  originLat?: number;
  originLon?: number;
  destLat?: number;
  destLon?: number;
  lastSeen: number;
}

export class Poller {
  private timer: ReturnType<typeof setInterval> | null = null;
  private apiTimer: ReturnType<typeof setInterval> | null = null;
  private status: SourceStatus;
  private last: Aircraft[] = [];
  /** Most recent API snapshot, used to supplement (or fall back for) the radio. */
  private lastApi: Aircraft[] = [];
  /** Timestamp of the last successful API supplement fetch (ms epoch). */
  private lastApiOkAt: number | null = null;
  /** hex -> last good enrichment, so resolved routes never flicker back to "—". */
  private sticky = new Map<string, StickyEnrichment>();
  /** hex -> a route the geometry contradicted, for this callsign. Once caught
   *  (e.g. climbing out of SFO), it stays dropped after the plane levels off
   *  and the check can no longer tell. Keeps what the geometry did prove. */
  private rejectedRoutes = new Map<
    string,
    { callsign: string; knownOrigin?: string; knownDestination?: string; lastSeen: number }
  >();
  /** Why the last poll failed per source, formatted for the status line. */
  private lastRadioError: string | null = null;
  private lastApiError: string | null = null;
  /** Per-source error log deduplication (log once on change, remind hourly). */
  private lastErrorLog: Record<
    DataSource,
    { key: string; at: number; suppressed: number } | null
  > = { radio: null, api: null };
  /** After an HTTP 429, no API requests until this timestamp. */
  private apiBackoffUntil = 0;
  /** The apiUrl that earned the backoff — it doesn't carry over to another. */
  private apiBackoffFor: string | null = null;
  /** When the api source was last asked for the primary feed. */
  private lastApiPollAt = 0;
  private tickInFlight = false;
  private apiInFlight = false;
  private gate: AggregatorGate;

  constructor(private o: PollerOptions) {
    this.gate = o.gate ?? new AggregatorGate();
    this.status = {
      source: o.source,
      ok: false,
      count: 0,
      lastOk: null,
    };
  }

  getSnapshot(): { now: number; aircraft: Aircraft[] } {
    return { now: Date.now(), aircraft: this.last };
  }
  getStatus(): SourceStatus {
    return this.status;
  }
  setSource(source: DataSource): void {
    this.o.source = source;
    this.status.source = source;
    this.syncApiTimer();
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.o.pollMs);
    this.syncApiTimer();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.apiTimer) clearInterval(this.apiTimer);
    this.timer = null;
    this.apiTimer = null;
  }

  /**
   * The supplement timer should only run when the radio is primary — it exists
   * to keep landing aircraft alive when local ADS-B drops them. When the API is
   * itself the primary source, `tick()` already polls it, so a second timer just
   * doubles the request rate into the aggregator's rate limit (429s there make
   * polls fail, the display extrapolates, then drops aircraft — the "planes
   * disappearing and reappearing" in #15). Reconcile it against the live source.
   */
  private syncApiTimer(): void {
    const want = this.o.source === "radio" && this.o.supplementApi;
    if (want && !this.apiTimer && this.timer) {
      void this.refreshApi();
      this.apiTimer = setInterval(
        () => void this.refreshApi(),
        Math.max(this.o.apiPollMs, API_MIN_POLL_MS),
      );
    } else if (!want && this.apiTimer) {
      clearInterval(this.apiTimer);
      this.apiTimer = null;
      this.lastApi = [];
      this.lastApiOkAt = null;
      this.lastApiError = null;
    }
  }

  private async fetchList(source: DataSource, now: number): Promise<Aircraft[] | null> {
    const url = source === "radio" ? this.o.getConfig().radioUrl : this.buildApiUrl();
    try {
      const json = await fetchJson(url);
      const rawList: RawAircraft[] = json.aircraft ?? json.ac ?? [];
      // Document age at read time (readsb `now` is epoch seconds). Clamped:
      // an aggregator's clock skew must not turn into phantom staleness.
      const jsonAgeSec =
        typeof json.now === "number"
          ? Math.min(2, Math.max(0, now / 1000 - json.now))
          : 0;
      const list: Aircraft[] = [];
      for (const raw of rawList) {
        const ac = normalize(raw, now, jsonAgeSec);
        if (ac) list.push(ac);
      }
      if (source === "radio") this.lastRadioError = null;
      else this.lastApiError = null;
      if (this.lastErrorLog[source]) {
        console.log(`[poller] ${source} feed recovered`);
        this.lastErrorLog[source] = null;
      }
      // Area APIs sometimes return a far wider box than the radius we asked
      // for, so a 3-mile setup ends up showing flights across the country.
      // Trim to the configured radius ourselves (matching the renderer's
      // radiusMiles * 1.08 cutoff). The radio feed is already local-only.
      return source === "api" ? this.withinRadius(list) : list;
    } catch (e) {
      const reason = describeFetchError(e, source);
      if (source === "api" && e instanceof HttpError && e.status === 429) {
        this.apiBackoffUntil = now + RATE_LIMIT_BACKOFF_MS;
        this.apiBackoffFor = this.o.getConfig().apiUrl;
      }
      let host = url;
      try {
        host = new URL(url).host;
      } catch {
        // keep the raw url — a malformed one is itself the diagnosis
      }
      const errMsg = `${source} fetch failed: ${reason} (${host})`;
      if (source === "radio") this.lastRadioError = errMsg;
      else this.lastApiError = errMsg;
      const logKey = `${reason} — ${url}`;
      const prev = this.lastErrorLog[source];
      if (!prev || prev.key !== logKey) {
        this.lastErrorLog[source] = { key: logKey, at: now, suppressed: 0 };
        console.error(`[poller] ${source} fetch failed: ${logKey}`);
      } else if (now - prev.at >= 60 * 60_000) {
        const suppressed = prev.suppressed + 1;
        this.lastErrorLog[source] = { key: logKey, at: now, suppressed: 0 };
        console.error(
          `[poller] ${source} fetch failed: ${logKey} (still failing; ${suppressed} suppressed)`,
        );
      } else {
        prev.suppressed++;
      }
      return null;
    }
  }

  private async refreshApi(): Promise<void> {
    if (this.apiInFlight) return;
    if (this.o.getConfig().planetariumMode) return;
    if (this.apiBackedOff(Date.now())) return;
    this.apiInFlight = true;
    try {
      await this.gate.wait();
      const fetchedAt = Date.now();
      const list = await this.fetchList("api", fetchedAt);
      if (list) {
        this.lastApi = list;
        this.lastApiOkAt = fetchedAt;
      }
    } catch (err) {
      console.error("[poller] refreshApi error:", err instanceof Error ? err.message : err);
    } finally {
      this.apiInFlight = false;
    }
  }

  /** Still inside a 429 backoff? One provider's rate limit says nothing about
   *  the next, so a new API URL from the control panel is tried right away. */
  private apiBackedOff(now: number): boolean {
    return now < this.apiBackoffUntil && this.apiBackoffFor === this.o.getConfig().apiUrl;
  }

  /** Keep only aircraft within the configured display radius. Position-less
   *  records are kept — they're extrapolated from the last known fix client-side. */
  private withinRadius(list: Aircraft[]): Aircraft[] {
    const c = this.o.getConfig();
    const maxMi = c.radiusMiles * 1.08;
    return list.filter((ac) => {
      if (ac.lat == null || ac.lon == null) return true;
      const mi = metersToMiles(rangeMeters(llToMeters(ac.lat, ac.lon, c.centerLat, c.centerLon)));
      return mi <= maxMi;
    });
  }

  private buildApiUrl(): string {
    const c = this.o.getConfig();
    const r = Math.min(250, Math.ceil(c.radiusMiles * NM_PER_MILE) + 1);
    return buildPointUrl(c.apiUrl, c.centerLat, c.centerLon, r);
  }

  private async tick(): Promise<void> {
    if (this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      await this.doTick();
    } catch (err) {
      console.error("[poller] tick error:", err instanceof Error ? err.message : err);
    } finally {
      this.tickInFlight = false;
    }
  }

  private async doTick(): Promise<void> {
    let now = Date.now();

    if (this.o.getConfig().planetariumMode) {
      this.last = [];
      this.status = {
        source: this.o.source,
        ok: true,
        count: 0,
        lastOk: now,
        message: "Aircraft display disabled",
      };
      this.o.onSnapshot(now, []);
      this.o.onStatus(this.status);
      return;
    }

    if (this.o.source === "api" && this.apiBackedOff(now)) {
      const waitS = Math.ceil((this.apiBackoffUntil - now) / 1000);
      this.status = {
        ...this.status,
        ok: false,
        message: `API rate limited — retrying in ${waitS}s`,
      };
      this.o.onStatus(this.status);
      return;
    }
    if (this.o.source === "api") {
      // The timer ticks at the radio rate; the aggregator gets every other one.
      if (now - this.lastApiPollAt < API_MIN_POLL_MS - TIMER_SLACK_MS) return;
      this.lastApiPollAt = now;
      await this.gate.wait();
      now = Date.now();
    }
    const primary = await this.fetchList(this.o.source, now);
    const supplement = this.o.source === "radio" && this.o.supplementApi;
    const apiMaxAgeMs = Math.max(this.o.apiPollMs * 4, 30_000);
    const apiFresh = this.lastApiOkAt !== null && now - this.lastApiOkAt <= apiMaxAgeMs;

    if (primary === null) {
      // In radio mode with API supplement enabled, gracefully fall back to the
      // public API snapshot whenever the local radio is unplugged or offline.
      if (supplement && apiFresh) {
        const fallback = this.lastApi.map((ac) => ({ ...ac }));
        for (const ac of fallback) this.enrich(ac, now);
        this.last = fallback;
        this.pruneSticky(now);
        this.status = {
          source: this.o.source,
          ok: true,
          count: fallback.length,
          lastOk: this.lastApiOkAt,
          message: `API fallback (${this.lastRadioError ?? "radio unavailable"})`,
        };
        this.o.onSnapshot(now, fallback);
        this.o.onStatus(this.status);
        return;
      }

      const primaryErr =
        this.o.source === "radio" ? this.lastRadioError : this.lastApiError;
      const msg =
        supplement && this.lastApiError
          ? `${primaryErr ?? "radio fetch failed"} · ${this.lastApiError}`
          : primaryErr ?? "source fetch failed";
      this.status = {
        ...this.status,
        ok: false,
        message: msg,
      };
      this.o.onStatus(this.status);
      return;
    }

    const freshApiList = supplement && apiFresh ? this.lastApi : [];
    const merged = supplement ? mergeSources(primary, freshApiList) : primary;
    for (const ac of merged) this.enrich(ac, now);
    this.last = merged;
    this.pruneSticky(now);
    const statusMsg = !supplement
      ? undefined
      : apiFresh
        ? `radio + ${freshApiList.length} via API`
        : this.lastApiError
          ? `radio only (${this.lastApiError})`
          : `radio + ${freshApiList.length} via API`;
    this.status = {
      source: this.o.source,
      ok: true,
      count: merged.length,
      lastOk: now,
      message: statusMsg,
    };
    this.o.onSnapshot(now, merged);
    this.o.onStatus(this.status);
  }

  private enrich(ac: Aircraft, now: number): void {
    // Instant table lookups first.
    ac.typeName = lookupType(ac.typeCode);
    ac.airline = lookupAirline(ac.flight);

    // adsbdb fills gaps (route + better type), from cache when available.
    const e = this.o.enricher.enrichSync(ac.hex, ac.flight, now);
    const route = this.plausibleRoute(ac, e.route, now);
    const rejected = route !== e.route;
    if (route) {
      ac.airline = ac.airline ?? e.route?.airline;
      ac.origin = route.origin ?? ac.origin;
      ac.destination = route.destination ?? ac.destination;
      ac.originName = route.originName ?? ac.originName;
      ac.destName = route.destName ?? ac.destName;
      ac.originLat = route.originLat ?? ac.originLat;
      ac.originLon = route.originLon ?? ac.originLon;
      ac.destLat = route.destLat ?? ac.destLat;
      ac.destLon = route.destLon ?? ac.destLon;
    }
    if (e.aircraft) {
      ac.typeName = ac.typeName ?? e.aircraft.typeName;
      ac.registration = ac.registration ?? e.aircraft.registration;
    }

    // Sticky merge: once we've resolved something for this hex, never drop it
    // back to undefined on a later snapshot (prevents label flicker).
    const prev = this.sticky.get(ac.hex);
    ac.typeName = ac.typeName ?? prev?.typeName;
    ac.airline = ac.airline ?? prev?.airline;
    ac.registration = ac.registration ?? prev?.registration;
    // A rejected route must not come back from the sticky copy.
    if (!rejected) {
      ac.origin = ac.origin ?? prev?.origin;
      ac.destination = ac.destination ?? prev?.destination;
      ac.originName = ac.originName ?? prev?.originName;
      ac.destName = ac.destName ?? prev?.destName;
      ac.originLat = ac.originLat ?? prev?.originLat;
      ac.originLon = ac.originLon ?? prev?.originLon;
      ac.destLat = ac.destLat ?? prev?.destLat;
      ac.destLon = ac.destLon ?? prev?.destLon;
    }
    this.sticky.set(ac.hex, {
      typeName: ac.typeName,
      airline: ac.airline,
      origin: ac.origin,
      destination: ac.destination,
      registration: ac.registration,
      originName: ac.originName,
      destName: ac.destName,
      originLat: ac.originLat,
      originLon: ac.originLon,
      destLat: ac.destLat,
      destLon: ac.destLon,
      lastSeen: now,
    });
  }

  /**
   * The enricher's route if the aircraft's geometry doesn't contradict it;
   * otherwise only what the geometry proves (maybe nothing). Returns the same
   * object when accepted, so callers can compare identity.
   */
  private plausibleRoute(ac: Aircraft, route: RouteFields | undefined, now: number): RouteFields | undefined {
    const callsign = ac.flight?.trim().toUpperCase() ?? "";
    let rej = this.rejectedRoutes.get(ac.hex);
    if (rej && rej.callsign !== callsign) {
      this.rejectedRoutes.delete(ac.hex);
      rej = undefined;
    }
    if (route) {
      const v = checkRoute(ac, route, this.o.getConfig().airport ?? SFO_AIRPORT);
      if (!v.ok) {
        rej = {
          callsign,
          knownOrigin: rej?.knownOrigin ?? v.knownOrigin,
          knownDestination: rej?.knownDestination ?? v.knownDestination,
          lastSeen: now,
        };
        this.rejectedRoutes.set(ac.hex, rej);
      }
    }
    if (!rej) return route;
    rej.lastSeen = now;
    return { origin: rej.knownOrigin, destination: rej.knownDestination };
  }

  /** Drop sticky entries for aircraft long gone (keep the map small). */
  private pruneSticky(now: number): void {
    for (const [hex, s] of this.sticky) {
      if (now - s.lastSeen > 600_000) this.sticky.delete(hex);
    }
    for (const [hex, r] of this.rejectedRoutes) {
      if (now - r.lastSeen > 600_000) this.rejectedRoutes.delete(hex);
    }
  }
}
