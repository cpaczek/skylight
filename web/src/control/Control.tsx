import { useEffect, useMemo, useState } from "react";
import type { Airport, Config, ShowFields, LocationProfile } from "@shared/index.js";
import { convertAltitude, convertAltitudeToFt, convertDistance, convertDistanceToMi, round } from "@shared/index.js";
import { formatLatLon } from "@shared/format.js";
import { CONSTELLATIONS } from "@shared/stars.js";
import { geoAvailability, geoErrorMessage } from "../lib/geolocation.js";
import { useStream } from "../lib/useStream.js";
import { nextISSPass, type Tle } from "../display/celestial.js";
import { nextSkyEvent } from "../display/skyEvents.js";
import { labelLines } from "../display/renderer.js";
import { ColorRow, Row, Section, Segmented, Slider, TextInput, Toggle } from "./components.js";

function skyTimeLabel(offsetMin: number): string {
  if (offsetMin === 0) return "live";
  const d = new Date(Date.now() + offsetMin * 60000);
  return d.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

function fmtIn(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// Sky events can be minutes (a late ISS-style pass) to months (a solstice) out,
// so this reads in the largest sensible unit rather than always minutes.
function fmtUntil(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

const SKY_TIME_MAX_MIN = 720; // the sky-time slider spans +/- 12h; jumps must fit it

const FIELD_LABELS: Record<keyof ShowFields, string> = {
  name: "Name",
  type: "Type",
  altitude: "Altitude",
  speed: "Speed",
  verticalRate: "Vert. rate",
  destination: "Departing / Arriving",
  registration: "Registration",
};

export function Control() {
  const { state, conn } = useStream("control");
  const cfg = state.config;

  // Location editor (Nominatim via the server's /api/geocode).
  const [geoBusy, setGeoBusy] = useState(false);
  const [geoErr, setGeoErr] = useState<string | null>(null);

  // Airport runway import (OurAirports via the server's /api/airport).
  const [apBusy, setApBusy] = useState(false);
  const [apErr, setApErr] = useState<string | null>(null);

  // ISS pass finder (for the Sky section).
  const [tles, setTles] = useState<Tle[]>([]);
  useEffect(() => {
    let on = true;
    fetch("/api/tle")
      .then((r) => (r.ok ? r.json() : []))
      .then((t) => on && setTles(t as Tle[]))
      .catch(() => {});
    return () => {
      on = false;
    };
  }, []);
  const nextPass = useMemo(
    () => (tles.length && cfg ? nextISSPass(Date.now(), cfg.centerLat, cfg.centerLon, tles) : null),
    [tles, cfg?.centerLat, cfg?.centerLon],
  );

  // Soonest "look up" sky event (moon phase, eclipse, meteor shower, …) for the nudge chip.
  const skyEvent = useMemo(
    () => (cfg?.showSkyEvents ? nextSkyEvent(Date.now(), cfg.centerLat, cfg.centerLon) : null),
    [cfg?.showSkyEvents, cfg?.centerLat, cfg?.centerLon],
  );

  if (!cfg) {
    return (
      <div className="loading">
        <div className={`dot ${state.connected ? "ok" : "bad"}`} />
        {state.connected ? "Loading config…" : "Connecting to tracker…"}
      </div>
    );
  }

  const set = (patch: Partial<Config>) => conn.patchConfig(patch);
  const setField = (k: keyof ShowFields, v: boolean) =>
    conn.patchConfig({ showFields: { ...cfg.showFields, [k]: v } });
  const statusMessage = state.status?.message ? ` · ${state.status.message}` : "";

  const changeLocation = async (q: string) => {
    if (!q.trim()) return;
    setGeoBusy(true);
    setGeoErr(null);
    try {
      const r = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`);
      if (!r.ok) {
        setGeoErr(r.status === 404 ? `No match for “${q}”` : "Lookup failed");
        return;
      }
      const hit = (await r.json()) as { lat: number; lon: number; name: string };
      set({ centerLat: hit.lat, centerLon: hit.lon, locationName: hit.name });
    } catch {
      setGeoErr("Lookup failed");
    } finally {
      setGeoBusy(false);
    }
  };

  // --- saved location profiles (favorite airports) ---
  const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const atCurrent = (p: { lat: number; lon: number }) =>
    Math.abs(p.lat - cfg.centerLat) < 1e-4 && Math.abs(p.lon - cfg.centerLon) < 1e-4;
  const switchToProfile = (p: LocationProfile) =>
    set({
      centerLat: p.lat,
      centerLon: p.lon,
      radiusMiles: p.radiusMiles,
      locationName: p.name,
      // Restore the runway overlay saved with the profile (#62). Older
      // profiles without one keep whatever airport is currently loaded.
      ...(p.airport ? { airport: p.airport, showAirport: p.showAirport ?? true } : {}),
    });
  const saveCurrentProfile = () => {
    const name = cfg.locationName?.trim() || formatLatLon(cfg.centerLat, cfg.centerLon);
    const profile: LocationProfile = {
      id: genId(),
      name,
      lat: cfg.centerLat,
      lon: cfg.centerLon,
      radiusMiles: cfg.radiusMiles,
      airport: cfg.airport,
      showAirport: cfg.showAirport,
    };
    // Replace any existing profile already saved at this spot.
    const rest = cfg.locationProfiles.filter((p) => !atCurrent(p));
    set({ locationProfiles: [...rest, profile] });
  };
  const removeProfile = (id: string) =>
    set({ locationProfiles: cfg.locationProfiles.filter((p) => p.id !== id) });
  const centerOnTraffic = () => {
    const ac = state.aircraft.filter((a) => a.lat != null && a.lon != null);
    if (!ac.length) return;
    const lat = ac.reduce((s, a) => s + (a.lat as number), 0) / ac.length;
    const lon = ac.reduce((s, a) => s + (a.lon as number), 0) / ac.length;
    set({ centerLat: lat, centerLon: lon, locationName: "Traffic center" });
  };

  // Import runway geometry for any airport and draw it on the ceiling.
  const importAirport = async (code: string) => {
    if (!code.trim()) return;
    setApBusy(true);
    setApErr(null);
    try {
      const r = await fetch(`/api/airport?code=${encodeURIComponent(code.trim())}`);
      const body = (await r.json()) as Airport & { error?: string };
      if (!r.ok) {
        setApErr(body.error ?? "Lookup failed");
        return;
      }
      set({ airport: body, showAirport: true });
    } catch {
      setApErr("Lookup failed");
    } finally {
      setApBusy(false);
    }
  };
  const centerOnAirport = () =>
    set({
      centerLat: cfg.airport.lat,
      centerLon: cfg.airport.lon,
      locationName: cfg.airport.fullName ?? cfg.airport.icao,
    });

  const useCurrentLocation = () => {
    const availability = geoAvailability({
      hasGeolocation: Boolean(navigator.geolocation),
      isSecureContext: window.isSecureContext,
      hostname: window.location.hostname,
    });
    if (!availability.ok) {
      setGeoErr(availability.message);
      return;
    }
    setGeoBusy(true);
    setGeoErr(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        set({
          centerLat: pos.coords.latitude,
          centerLon: pos.coords.longitude,
          locationName: "Current location",
        });
        setGeoBusy(false);
      },
      (err) => {
        setGeoBusy(false);
        const insecureContext =
          !geoAvailability({
            hasGeolocation: true,
            isSecureContext: window.isSecureContext,
            hostname: window.location.hostname,
          }).ok;
        setGeoErr(geoErrorMessage(err.code, insecureContext));
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60_000 },
    );
  };

  // plane preview card
  const planePreview = labelLines(
    cfg,
    {
      "hex": "4cad7b",
      "flight": "BA001",
      "lat": 52.4841701,
      "lon": -1.9037858,
      "altBaro": 60000,
      "altGeom": 24325,
      "gs": 1173.118,
      "track": 155.18,
      "baroRate": -1536,
      "registration": "G-BOAA",
      "typeCode": "CONC",
      "typeName": "Concorde",
      "airline": "British Airways",
      "origin": "JFK",
      "destination": "LHR",
      "originName": "New York",
      "destName": "London",
      "originLat": 40.641766,
      "originLon": -73.780968,
      "destLat": 51.4706,
      "destLon": -0.461941
    },
  );

  return (
    <div className="control">
      <header className="topbar">
        <div className="brand">
          <span className={`dot ${state.connected ? "ok" : "bad"}`} />
          Ceiling Tracker
        </div>
        <div className="stat">
          {state.status?.source ?? "—"} · {state.aircraft.length} overhead{statusMessage}
        </div>
      </header>

      <main>
        <Section title="Location">
          <Row label={cfg.locationName || "Location"} hint={formatLatLon(cfg.centerLat, cfg.centerLon)}>
            <div className="loc-bar">
              <TextInput
                key={cfg.locationName}
                value=""
                placeholder="city, airport, or lat,lon"
                ariaLabel="Change location"
                onCommit={changeLocation}
              />
              <button
                type="button"
                className="loc-btn"
                aria-label="Use current location"
                disabled={geoBusy}
                onClick={useCurrentLocation}
              >
                Current
              </button>
            </div>
          </Row>
          {geoBusy && <Row label="" hint="resolving…"><span /></Row>}
          {geoErr && <Row label="" hint={geoErr}><span /></Row>}
          <div className="chips">
            {cfg.locationProfiles.map((pr) => (
              <span key={pr.id} className={`profile-chip ${atCurrent(pr) ? "on" : ""}`}>
                <button className="profile-name" onClick={() => switchToProfile(pr)}>
                  {pr.name}
                </button>
                <button
                  className="profile-del"
                  aria-label={`Delete ${pr.name}`}
                  onClick={() => removeProfile(pr.id)}
                >
                  ×
                </button>
              </span>
            ))}
            <button className="chip" onClick={saveCurrentProfile}>
              + Save current
            </button>
            {state.aircraft.length > 0 && (
              <button className="chip" onClick={centerOnTraffic}>
                Center on traffic
              </button>
            )}
          </div>
          <Row
            label="Runways"
            hint={`${cfg.airport.icao}${cfg.airport.fullName ? ` · ${cfg.airport.fullName}` : ""}`}
          >
            <div className="loc-bar">
              <TextInput
                key={cfg.airport.icao}
                value=""
                placeholder="airport code (KSFO, EDDF, SNA…)"
                ariaLabel="Import airport runways"
                onCommit={importAirport}
              />
              <button
                type="button"
                className="loc-btn"
                aria-label="Center view on the airport"
                disabled={apBusy}
                onClick={centerOnAirport}
              >
                Center
              </button>
            </div>
          </Row>
          {apBusy && <Row label="" hint="importing runways…"><span /></Row>}
          {apErr && <Row label="" hint={apErr}><span /></Row>}
        </Section>

        <Section title="Source">
          <Row label="Radio URL" hint="dump1090 aircraft.json">
            <TextInput
              value={cfg.radioUrl}
              ariaLabel="Radio aircraft JSON URL"
              onCommit={(v) => {
                if (v !== cfg.radioUrl) set({ radioUrl: v });
              }}
            />
          </Row>
          <Row label="API URL" hint="aggregator · {lat}/{lon}/{r}">
            <TextInput
              value={cfg.apiUrl}
              ariaLabel="Aggregator API URL"
              onCommit={(v) => {
                if (v !== cfg.apiUrl) set({ apiUrl: v });
              }}
            />
          </Row>
        </Section>

        <Section title="Units">
          <Row label="Speed">
            <Segmented value={cfg.speedUnit}
              options={[
                { value: "kt", label: "kt" },
                { value: "mph", label: "mph" },
                { value: "kmh", label: "km/h" },
              ]}
              onChange={(v) => set({ speedUnit: v })} />
          </Row>
          <Row label="Altitude">
            <Segmented value={cfg.altitudeUnit}
              options={[
                { value: "ft", label: "ft" },
                { value: "m", label: "m" },
              ]}
              onChange={(v) => set({ altitudeUnit: v })} />
          </Row>
          <Row label="Distance">
            <Segmented value={cfg.distanceUnit}
              options={[
                { value: "mi", label: "mi" },
                { value: "km", label: "km" },
              ]}
              onChange={(v) => set({ distanceUnit: v })} />
          </Row>
        </Section>

        <Section title="Calibration">
          <Row label="Rotation" hint="align field to ceiling">
            <Slider id="rotationDeg" value={cfg.rotationDeg} min={0} max={355} step={5} unit="°"
              onChange={(v) => set({ rotationDeg: v })} />
          </Row>
          <Row label="Mirror horizontally" hint="looking-up flip">
            <Toggle value={cfg.mirrorX} onChange={(v) => set({ mirrorX: v })} />
          </Row>
          <Row label="Mirror vertically">
            <Toggle value={cfg.mirrorY} onChange={(v) => set({ mirrorY: v })} />
          </Row>
          <Row label="Label rotation" hint="text only, not the map">
            <Slider id="labelRotationDeg" value={cfg.labelRotationDeg} min={0} max={355} step={5} unit="°"
              onChange={(v) => set({ labelRotationDeg: v })} />
          </Row>
          <Row label="Radius" hint="wide ranges suit map projection best">
            <Slider id="radiusMiles" value={convertDistance(cfg.radiusMiles, cfg.distanceUnit)}
              min={convertDistance(0.5, cfg.distanceUnit)}
              max={convertDistance(100, cfg.distanceUnit)}
              step={convertDistance(0.5, cfg.distanceUnit)}
              unit={cfg.distanceUnit}
              onChange={(v) => set({ radiusMiles: round(convertDistanceToMi(v, cfg.distanceUnit), 1) })} />
          </Row>
          <Row label="Projection" hint="sky = realistic look-up motion">
            <Segmented
              value={cfg.projectionMode}
              options={[
                { value: "sky", label: "Sky" },
                { value: "map", label: "Map" },
              ]}
              onChange={(v) => set({ projectionMode: v })}
            />
          </Row>
        </Section>

        <Section title="View">
          <Row label="Theme">
            <Segmented value={cfg.theme}
              options={[
                { value: "ambient", label: "Ambient" },
                { value: "telemetry", label: "Telemetry" },
                { value: "focus", label: "Focus" },
              ]}
              onChange={(v) => set({ theme: v })} />
          </Row>
          <Row label="Brightness">
            <Slider id="brightness" value={cfg.brightness} min={0.1} max={1} step={0.05}
              onChange={(v) => set({ brightness: v })} />
          </Row>
          <Row label="Glyph size">
            <Slider id="glyphSizePx" value={cfg.glyphSizePx} min={6} max={40} step={1} unit="px"
              onChange={(v) => set({ glyphSizePx: v })} />
          </Row>
          <Row label="Trail length">
            <Slider id="trailSeconds" value={cfg.trailSeconds} min={0} max={120} step={5} unit="s"
              onChange={(v) => set({ trailSeconds: v })} />
          </Row>
          <Row label="Color by altitude">
            <Toggle value={cfg.altitudeColor} onChange={(v) => set({ altitudeColor: v })} />
          </Row>
        </Section>

        <Section title="Labels">
          <Row label="Density">
            <Segmented value={cfg.labelDensity}
              options={[
                { value: "all", label: "All" },
                { value: "nearestN", label: "Nearest N" },
                { value: "nearestOnly", label: "Nearest" },
              ]}
              onChange={(v) => set({ labelDensity: v })} />
          </Row>
          {cfg.labelDensity === "nearestN" && (
            <Row label="N">
              <Slider id="nearestN" value={cfg.nearestN} min={1} max={20} step={1}
                onChange={(v) => set({ nearestN: v })} />
            </Row>
          )}

          <div className="plane-preview">
            <h3 className="plane-preview-title">Plane detail</h3>
            <div className="chips">
              {(Object.keys(FIELD_LABELS) as (keyof ShowFields)[]).map((k) => (
                <button key={k}
                  className={`chip ${cfg.showFields[k] ? "on" : ""}`}
                  onClick={() => setField(k, !cfg.showFields[k])}>
                  {FIELD_LABELS[k]}
                </button>
              ))}
            </div>

            <Row label="Name display">
              <Segmented value={cfg.nameDisplay}
                 options={[
                   { value: "airline", label: "Airline" },
                   { value: "flight", label: "Flight number" },
                 ]}
                 onChange={(v) => set({ nameDisplay: v })} />
            </Row>

            <Row label="Departing / Arriving display">
              <Segmented value={cfg.locationDisplay}
                options={[
                  { value: "name", label: "Name" },
                  { value: "iata", label: "IATA" },
                ]}
                onChange={(v) => set({ locationDisplay: v })} />
            </Row>

            <h3 className="plane-preview-title">Preview</h3>
            <div className="plane-preview-card">
              {
                planePreview.map(
                  (row, index) => {
                    const text = row?.text?.split(/\s{2,}/);

                    if (!text) {
                      return null;
                    }

                    return (
                      <div key={`plane-preview-row-${index}`} className={`plane-preview-card-row plane-preview-card-row-${row?.kind}`}>
                        {text.map((t) => (<span key={t}>{t}</span>))}
                      </div>
                    );
                  }
                )
              }
            </div>
          </div>
        </Section>

        <Section title="Filters">
          <Row label="Min altitude" hint="hide ground/taxi">
            <Slider id="minAltitudeFt" value={convertAltitude(cfg.minAltitudeFt, cfg.altitudeUnit)}
              min={0}
              max={convertAltitude(10000, cfg.altitudeUnit)}
              step={convertAltitude(100, cfg.altitudeUnit)}
              unit={cfg.altitudeUnit}
              onChange={(v) => set({ minAltitudeFt: round(convertAltitudeToFt(v, cfg.altitudeUnit)) })} />
          </Row>
          <Row label="Max altitude">
            <Slider id="maxAltitudeFt" value={convertAltitude(cfg.maxAltitudeFt, cfg.altitudeUnit)}
              min={convertAltitude(1000, cfg.altitudeUnit)}
              max={convertAltitude(60000, cfg.altitudeUnit)}
              step={convertAltitude(1000, cfg.altitudeUnit)}
              unit={cfg.altitudeUnit}
              onChange={(v) => set({ maxAltitudeFt: round(convertAltitudeToFt(v, cfg.altitudeUnit)) })} />
          </Row>
          <Row label="Hide aircraft on ground">
            <Toggle value={cfg.hideOnGround} onChange={(v) => set({ hideOnGround: v })} />
          </Row>
        </Section>

        <Section title="Motion">
          <Row label="Interpolate">
            <Toggle value={cfg.interpolate} onChange={(v) => set({ interpolate: v })} />
          </Row>
          <Row label="Smoothing" hint="0 snap · 1 slow">
            <Slider id="smoothing" value={cfg.smoothing} min={0} max={0.9} step={0.02}
              onChange={(v) => set({ smoothing: v })} />
          </Row>
          <Row label="Max extrapolation">
            <Slider id="maxExtrapolationSec" value={cfg.maxExtrapolationSec} min={0} max={15} step={1} unit="s"
              onChange={(v) => set({ maxExtrapolationSec: v })} />
          </Row>
          <Row label="Drop after">
            <Slider id="staleSec" value={cfg.staleSec} min={5} max={60} step={1} unit="s"
              onChange={(v) => set({ staleSec: v })} />
          </Row>
          <Row label="Max FPS" hint="0 = uncapped">
            <Slider id="maxFps" value={cfg.maxFps} min={0} max={120} step={5} unit="fps"
              onChange={(v) => set({ maxFps: v })} />
          </Row>
        </Section>

        <Section title="Overlays">
          <Row label="Range rings">
            <Toggle value={cfg.rangeRings} onChange={(v) => set({ rangeRings: v })} />
          </Row>
          <Row label="Compass">
            <Toggle value={cfg.compass} onChange={(v) => set({ compass: v })} />
          </Row>
          <Row label="Airport runways" hint="SFO geometry; off if you've moved">
            <Toggle value={cfg.showAirport} onChange={(v) => set({ showAirport: v })} />
          </Row>
          <Row label="Highlight emergency">
            <Toggle value={cfg.highlightEmergency} onChange={(v) => set({ highlightEmergency: v })} />
          </Row>
          <Row label="On-screen HUD (display)">
            <Toggle value={cfg.showHud} onChange={(v) => set({ showHud: v })} />
          </Row>
        </Section>

        <Section title="Sky">
          <Row label="Planetarium mode" hint="Only show stars etc. - no planes">
            <Toggle value={cfg.planetariumMode} onChange={(v) => set({ planetariumMode: v })} />
          </Row>

          <Row label="Stars">
            <Toggle value={cfg.showStars} onChange={(v) => set({ showStars: v })} />
          </Row>
          {cfg.showStars && (
            <>
              <Row label="Star density" indent={true}>
                <Slider id="starMagLimit" value={cfg.starMagLimit} min={1} max={4} step={0.1}
                  onChange={(v) => set({ starMagLimit: v })} />
              </Row>
              <Row label="Star labels" hint="higher = more names" indent={true}>
                <Slider id="starLabelMagLimit" value={cfg.starLabelMagLimit} min={0} max={3} step={0.1}
                  onChange={(v) => set({ starLabelMagLimit: v })} />
              </Row>
              {CONSTELLATIONS.map((c) => (
                <Row key={c.id} label={c.name} indent={true}>
                  <Toggle value={cfg.constellations[c.id] !== false}
                    onChange={(v) => set({ constellations: { ...cfg.constellations, [c.id]: v } })} />
                </Row>
              ))}
            </>
          )}
          <Row label="Sun">
            <Toggle value={cfg.showSun} onChange={(v) => set({ showSun: v })} />
          </Row>
          <Row label="Moon">
            <Toggle value={cfg.showMoon} onChange={(v) => set({ showMoon: v })} />
          </Row>
          <Row label="Satellites & ISS">
            <Toggle value={cfg.showSatellites} onChange={(v) => set({ showSatellites: v })} />
          </Row>
          {cfg.showSatellites && (
            <Row label="Satellite labels" hint="name every satellite">
              <Toggle value={cfg.satelliteLabels} onChange={(v) => set({ satelliteLabels: v })} />
            </Row>
          )}
          <Row label="Planets" hint="Venus, Jupiter, Mars…">
            <Toggle value={cfg.showPlanets} onChange={(v) => set({ showPlanets: v })} />
          </Row>
          <Row label="Sky events" hint="look up: moon, eclipses, meteors">
            <Toggle value={cfg.showSkyEvents} onChange={(v) => set({ showSkyEvents: v })} />
          </Row>
          <Row label="Sky time" hint={skyTimeLabel(cfg.skyTimeOffsetMin)}>
            <Slider id="skyTimeOffsetMin" value={cfg.skyTimeOffsetMin} min={-720} max={720} step={5} unit="min"
              onChange={(v) => set({ skyTimeOffsetMin: v })} />
          </Row>
          <div className="chips">
            <button className={`chip ${cfg.skyTimeOffsetMin === 0 ? "on" : ""}`}
              onClick={() => set({ skyTimeOffsetMin: 0 })}>
              Live
            </button>
            {nextPass && (
              <button className="chip on"
                onClick={() => set({ skyTimeOffsetMin: Math.round((nextPass - Date.now()) / 60000) })}>
                ISS pass in {fmtIn(nextPass - Date.now())} → jump
              </button>
            )}
            {skyEvent && (() => {
              const offMin = Math.round((skyEvent.timeMs - Date.now()) / 60000);
              const canJump = offMin > 0 && offMin <= SKY_TIME_MAX_MIN;
              const text = `${skyEvent.label} in ${fmtUntil(skyEvent.timeMs - Date.now())}${skyEvent.detail ? ` · ${skyEvent.detail}` : ""}`;
              return canJump ? (
                <button className="chip on" onClick={() => set({ skyTimeOffsetMin: offMin })}>
                  {text} → jump
                </button>
              ) : (
                <span className="chip" title="Beyond the 12h sky-time window">{text}</span>
              );
            })()}
          </div>
        </Section>

        <Section title="Window to elsewhere">
          <Row label="Destination arcs" hint="great-circle toward dest">
            <Toggle value={cfg.showDestArc} onChange={(v) => set({ showDestArc: v })} />
          </Row>
          <Row label="Local time & distance">
            <Toggle value={cfg.showRouteDetail} onChange={(v) => set({ showRouteDetail: v })} />
          </Row>
        </Section>

        <Section title="Palette">
          <div className="palette">
            <ColorRow label="Background" value={cfg.palette.bg}
              onChange={(v) => set({ palette: { ...cfg.palette, bg: v } })} />
            <ColorRow label="Glyph" value={cfg.palette.glyph}
              onChange={(v) => set({ palette: { ...cfg.palette, glyph: v } })} />
            <ColorRow label="Trail" value={cfg.palette.trail}
              onChange={(v) => set({ palette: { ...cfg.palette, trail: v } })} />
            <ColorRow label="Accent" value={cfg.palette.accent}
              onChange={(v) => set({ palette: { ...cfg.palette, accent: v } })} />
            <ColorRow label="Warn" value={cfg.palette.warn}
              onChange={(v) => set({ palette: { ...cfg.palette, warn: v } })} />
            <ColorRow label="Grid" value={cfg.palette.grid}
              onChange={(v) => set({ palette: { ...cfg.palette, grid: v } })} />
            <ColorRow label="Text" value={cfg.palette.text}
              onChange={(v) => set({ palette: { ...cfg.palette, text: v } })} />
          </div>
        </Section>

        <Section title="System">
          <Row label="Anonymous usage ping" hint="once a day: a random id, version, radio or internet feed, Pi model. Never your location">
            <Toggle value={cfg.telemetry} onChange={(v) => set({ telemetry: v })} />
          </Row>
          <button
            className="reset"
            onClick={() => {
              if (window.confirm("Reset all settings to defaults?")) {
                conn.resetConfig();
              }
            }}
          >
            Reset all to defaults
          </button>
        </Section>
      </main>
    </div>
  );
}
