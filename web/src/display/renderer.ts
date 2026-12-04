// Canvas renderer — the art piece.
//
// Motion model: every fix is stamped with its local arrival time and pushed to a
// per-aircraft history. We render the world RENDER_DELAY_MS in the past and
// *interpolate* between the two surrounding real fixes (rather than extrapolating
// into the future). Interpolating between known points is buttery smooth and
// removes the once-per-second "snap" you get from naive dead-reckoning. The small
// added latency is irrelevant for an ambient ceiling piece.
//
// Sky projection (projectionMode = "sky"): each fix is converted from ground
// position + altitude to azimuth/elevation on a look-up hemisphere (zenith =
// center, horizon = edge). Interpolation happens in ground space, then the
// trig mapping runs every frame so apparent angular speed matches lying outside
// and watching the real sky — fast overhead, slow at the horizon.
//
// Visual language: pure black, luminous altitude-graded glyphs, comet trails that
// taper and fade, and restrained typography that fades in only for the nearest few.

import {
  llToMeters,
  project,
  pxPerMeter,
  convertDistance,
  deadReckon,
  rangeMeters,
  metersToMiles,
  formatSpeed,
  formatAltitude,
  formatDistance,
  horizonRadiusM,
  groundToSkyAngles,
  projectAircraft,
  projectSkyPoint,
  skyGlyphScale,
  lerpAzimuth,
  DEG,
  EMERGENCY_SQUAWKS,
  bearing,
  greatCircleMiles,
  routePlausible,
  FT_TO_M,
  KM_TO_M,
  MI_TO_M,
  type Aircraft,
  type Config,
  type GroundSample,
  type Meters,
  type Point,
  type SkyAngles,
} from "@shared/index.js";
import { classifyGlyph, drawAircraftGlyph, GLYPH_SCALE } from "./aircraftGlyph.js";
import { computeSky, type Sky, type Tle, type SkyBody } from "./celestial.js";
import { visibleAsterisms } from "./stars.js";
import tzLookup from "tz-lookup";

/** How far in the past we render, ms. Just over the ~1 Hz fix interval. */
const RENDER_DELAY_MS = 1150;

/** Characteristic tints for the naked-eye planets, as "r,g,b". */
const PLANET_COLORS: Record<string, string> = {
  Venus: "255,244,214",
  Jupiter: "245,226,184",
  Mars: "232,131,90",
  Saturn: "232,217,160",
  Mercury: "200,192,176",
};

/** Screen radius for a planet glyph from its magnitude. */
function planetDrawSize(mag: number): number {
  return Math.max(1.6, Math.min(4, 3 - mag * 0.5));
}

/** Screen radius for a star glyph from its magnitude. */
function starDrawSize(mag: number): number {
  return Math.max(0.6, 2.6 - mag * 0.7);
}

/** Gap between sky-object edge and label anchor, px. */
const SKY_LABEL_GAP = 4;

interface SkyLabelEntry {
  p: Point;
  name: string;
  color: string;
  size: number;
  alpha: number;
  /** Lower = brighter / more important; gets the preferred slot first. */
  priority: number;
}

interface Sample {
  t: number; // performance.now() at arrival
  m: Meters;
  altFt: number;
  track?: number;
  gs?: number;
}

interface Track {
  ac: Aircraft;
  history: Sample[];
  firstSeen: number;
  lastSeen: number;
  hasPos: boolean;
  /** Smoothed appearance alpha (fade in on spawn, out when stale). */
  life: number;
  /** Eased on-screen glyph heading (rad), so track updates rotate smoothly. */
  headingSmooth?: number;
}

type ProjOpts = Parameters<typeof project>[1];

// Altitude colour ramp — warm low, cool high. Tuned to glow on black.
const ALT_STOPS: [number, [number, number, number]][] = [
  [0, [255, 138, 61]], // amber (ground / pattern)
  [4000, [255, 198, 92]], // gold
  [10000, [120, 224, 196]], // teal
  [20000, [110, 178, 255]], // sky blue
  [30000, [150, 150, 255]], // periwinkle
  [40000, [232, 236, 255]], // near-white
];

function altRamp(alt: number): [number, number, number] {
  if (alt <= ALT_STOPS[0][0]) return ALT_STOPS[0][1];
  for (let i = 1; i < ALT_STOPS.length; i++) {
    if (alt <= ALT_STOPS[i][0]) {
      const [a0, c0] = ALT_STOPS[i - 1];
      const [a1, c1] = ALT_STOPS[i];
      const f = (alt - a0) / (a1 - a0);
      return [
        c0[0] + (c1[0] - c0[0]) * f,
        c0[1] + (c1[1] - c0[1]) * f,
        c0[2] + (c1[2] - c0[2]) * f,
      ];
    }
  }
  return ALT_STOPS[ALT_STOPS.length - 1][1];
}

export function labelLines(cfg: Config, ac: Aircraft): { text: string; kind: "title" | "sub" }[] {
  const f = cfg.showFields;
  const out: { text: string; kind: "title" | "sub" }[] = [];

  const title = f.name ?
      cfg.nameDisplay === "flight" ?
        ac.flight ?? ac.hex.toUpperCase() :
        ac.airline
    : null;
  if (title) out.push({ text: title, kind: "title" });

  const sub: string[] = [];
  if (f.type && (ac.typeName || ac.typeCode)) sub.push(ac.typeName ?? ac.typeCode!);
  const alt = ac.altBaro ?? ac.altGeom;
  if (f.altitude) {
    if (ac.onGround) sub.push("GND");
    else if (alt != null) sub.push(formatAltitude(alt, cfg.altitudeUnit));
  }
  if (f.speed && ac.gs != null) sub.push(formatSpeed(ac.gs, cfg.speedUnit));
  if (f.verticalRate && ac.baroRate != null) {
    const sign = ac.baroRate > 0 ? "+" : "";
    sub.push(`${sign}${ac.baroRate} fpm`);
  }
  if (sub.length) out.push({ text: sub.join("   "), kind: "sub" });

  if (f.destination && ac.destination && routePlausible(ac, cfg)) {
    const origin = cfg?.locationDisplay === "name" && ac.originName ? ac.originName : ac.origin ?? "";
    const destination = cfg?.locationDisplay === "name" && ac.destName ? ac.destName : ac.destination ?? "";
    out.push({ text: [origin, destination].join(' → '), kind: "sub" });

    if (cfg.showRouteDetail && ac.destLat != null && ac.destLon != null) {
      const bits: string[] = [`${localTimeAt(ac.destLat, ac.destLon)} local`];
      if (ac.lat != null && ac.lon != null) {
        const mi = Math.round(greatCircleMiles(ac.lat, ac.lon, ac.destLat, ac.destLon));
        if (mi > 1) bits.push(`${formatDistance(mi, cfg.distanceUnit)} to go`);
      }
      out.push({ text: bits.join("   ·   "), kind: "sub" });
    }
  }
  if (f.registration && ac.registration) out.push({ text: ac.registration, kind: "sub" });
  return out;
}

const rgba = (c: [number, number, number], a: number) =>
  `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;

interface Visible {
  tr: Track;
  sample: GroundSample;
  sky: SkyAngles | null;
  p: Point;
  heading: number;
  rangeMi: number;
  alpha: number;
  color: [number, number, number];
  emergency: boolean;
  sizeScale: number;
}

export interface Pickable {
  id: string;
  kind: "aircraft" | "satellite";
  x: number;
  y: number;
  ac?: Aircraft;
  sat?: SkyBody;
}

export class Renderer {
  private ctx: CanvasRenderingContext2D;
  private tracks = new Map<string, Track>();
  private raf = 0;
  private dpr = 1;
  private w = 0;
  private h = 0;
  private prevFrame = 0;
  /** When the next frame is due (ms, rAF clock), for the maxFps cap.
   *  0 = uninitialized; set on the first capped frame. */
  private nextFrameDue = 0;
  /** Current frame time in seconds, for animating props/rotors. */
  private frameT = 0;

  // Sky layer state.
  private tles: Tle[] = [];
  private tlesVersion = 0;
  private sky: Sky = { stars: [], sats: [], planets: [] };
  private staticSkyComputedAt = -Infinity;
  private staticSkyQueryKey = "";
  private staticSkyVersion = 0;
  private satsComputedAt = -Infinity;
  private satsQueryKey = "";

  // Offscreen cache for static/slow backdrop layers (background fill, stars,
  // constellations, sun/moon/planets, range rings, compass, airport runways).
  // Rebuilt only when resized, config changes, or the 10 s static sky ticks.
  private bgCanvas: HTMLCanvasElement | null = null;
  private bgCtx: CanvasRenderingContext2D | null = null;
  private backdropKey = "";
  private staticSkyLabelBoxes: { x: number; y: number; w: number; h: number }[] = [];

  /** When the source went down (rAF clock), null while healthy. While down,
   *  the staleness clock pauses so a transient fetch failure doesn't wipe the
   *  sky and re-spawn everything seconds later (#24). */
  private sourceDownAt: number | null = null;

  private lastPickables: Pickable[] = [];
  private satPickables: Pickable[] = [];
  private lastAlpha = new Map<string, number>();
  private hoveredId: string | null = null;
  private lastFrameDt = 0.016;
  private selectedId: string | null = null;
  private hoverScale = new Map<string, number>();

  constructor(
    private canvas: HTMLCanvasElement,
    private getConfig: () => Config,
  ) {
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("2D canvas context unavailable");
    this.ctx = ctx;
    this.resize();
  }

  start(): void {
    void this.fetchTles();
    setInterval(() => void this.fetchTles(), 3600_000);
    const loop = (now: number) => {
      this.raf = requestAnimationFrame(loop);
      // Cap to maxFps via an accumulator: advance a running "due" time by whole
      // frame intervals so the cadence stays anchored to a schedule (even
      // pacing, no drift) rather than to actual draw timestamps. fps <= 0 means
      // uncapped — draw on every rAF tick.
      const fps = this.getConfig().maxFps;
      if (fps > 0) {
        const interval = 1000 / fps;
        if (this.nextFrameDue === 0) this.nextFrameDue = now;
        if (now < this.nextFrameDue) return; // not due yet — skip this tick
        this.nextFrameDue += interval;
        // If we've fallen more than a frame behind (e.g. tab was backgrounded
        // or a draw stalled), resync to avoid a burst of catch-up frames.
        if (now - this.nextFrameDue > interval) this.nextFrameDue = now + interval;
      } else {
        this.nextFrameDue = 0; // reset so re-enabling the cap starts clean
      }
      this.draw();
    };
    this.raf = requestAnimationFrame(loop);
  }

  setHovered(id: string | null): void {
    this.hoveredId = id;
  }

  setSelected(id: string | null): void {
    this.selectedId = id;
  }

  getPickables(): Pickable[] {
    return [...this.lastPickables, ...this.satPickables];
  }

  getScreenPos(id: string): { x: number; y: number } | null {
    const p =
      this.lastPickables.find((p) => p.id === id) ??
      this.satPickables.find((p) => p.id === id);
    return p ? { x: p.x, y: p.y } : null;
  }

  getPickable(id: string): Pickable | null {
    return (
      this.lastPickables.find((p) => p.id === id) ??
      this.satPickables.find((p) => p.id === id) ??
      null
    );
  }

  /** Current on-screen render alpha (0..1) for a tracked aircraft — the same
   *  value driving the glyph's actual visible fade (edge-of-radius fade +
   *  spawn/stale fade combined), or 0 if it's not currently being drawn at
   *  all. Lets card UI mirror the glyph's true fade instead of a value that
   *  can stay pinned at 1 while the glyph has already faded to invisible. */
  getAlpha(hex: string): number {
    return this.lastAlpha.get(hex) ?? 0;
  }

  /** Smoothly eases a glyph's size multiplier toward 1.45× when active
   *  (hovered/selected), back to 1× otherwise. Self-prunes so the map never
   *  grows unbounded across the thousands of satellites that pass through. */
  private easedScale(id: string, active: boolean): number {
    const target = active ? 1.45 : 1;
    const cur = this.hoverScale.get(id) ?? 1;
    const next = cur + (target - cur) * Math.min(1, this.lastFrameDt * 8);
    if (!active && Math.abs(next - 1) < 0.01) {
      this.hoverScale.delete(id);
      return 1;
    }
    this.hoverScale.set(id, next);
    return next;
  }

  private async fetchTles(): Promise<void> {
    try {
      const res = await fetch("/api/tle");
      if (res.ok) {
        this.tles = (await res.json()) as Tle[];
        this.tlesVersion++;
      }
    } catch {
      /* keep whatever we had */
    }
  }
  stop(): void {
    if (this.raf && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    if (this.bgCanvas) {
      this.bgCanvas.width = 0;
      this.bgCanvas.height = 0;
      this.bgCanvas = null;
      this.bgCtx = null;
      this.backdropKey = "";
    }
  }

  resize(): void {
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = this.canvas.clientWidth;
    this.h = this.canvas.clientHeight;
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.backdropKey = "";
  }

  /** Source health from server status messages. */
  setSourceOk(ok: boolean): void {
    if (ok) this.sourceDownAt = null;
    else this.sourceDownAt ??= performance.now();
  }

  /** Feed a fresh snapshot. Stamps each fix with local arrival time. */
  update(aircraft: Aircraft[]): void {
    const cfg = this.getConfig();
    const now = performance.now();
    for (const ac of aircraft) {
      if (!this.passesFilter(ac, cfg)) continue;
      const hasPos = ac.lat != null && ac.lon != null;
      const m = hasPos
        ? llToMeters(ac.lat!, ac.lon!, cfg.centerLat, cfg.centerLon)
        : { east: 0, north: 0 };
      const altFt = ac.altBaro ?? ac.altGeom ?? 0;
      let tr = this.tracks.get(ac.hex);
      if (!tr) {
        tr = { ac, history: [], firstSeen: now, lastSeen: now, hasPos, life: 0 };
        this.tracks.set(ac.hex, tr);
      }
      tr.ac = ac;
      tr.lastSeen = now;
      tr.hasPos = hasPos;
      if (hasPos) {
        const last = tr.history[tr.history.length - 1];
        // Dedup identical fixes (source sometimes repeats a position).
        if (
          !last ||
          last.m.east !== m.east ||
          last.m.north !== m.north ||
          last.altFt !== altFt
        ) {
          tr.history.push({ t: now, m, altFt, track: ac.track, gs: ac.gs });
        }
      }
    }
  }

  private passesFilter(ac: Aircraft, cfg: Config): boolean {
    if (cfg.hideOnGround && ac.onGround) return false;
    const alt = ac.altBaro ?? ac.altGeom;
    if (alt != null) {
      if (alt < cfg.minAltitudeFt) return false;
      if (alt > cfg.maxAltitudeFt) return false;
    }
    return true;
  }

  /** Interpolate a track's ground fix (+ altitude) at render time `tt`. */
  private sampleAt(tr: Track, tt: number, cfg: Config): GroundSample | null {
    const h = tr.history;
    if (h.length === 0) return null;
    if (tt <= h[0].t) return { m: h[0].m, altFt: h[0].altFt };
    const lastS = h[h.length - 1];
    if (tt >= lastS.t) {
      const dt = Math.min((tt - lastS.t) / 1000, cfg.maxExtrapolationSec);
      const m = cfg.interpolate
        ? deadReckon(lastS.m, lastS.track, lastS.gs, dt)
        : lastS.m;
      const vr = tr.ac.baroRate ?? 0;
      const altFt = lastS.altFt + (vr / 60) * dt;
      return { m, altFt };
    }
    for (let i = h.length - 1; i > 0; i--) {
      if (h[i - 1].t <= tt && tt <= h[i].t) {
        const a = h[i - 1];
        const b = h[i];
        const f = (tt - a.t) / Math.max(1, b.t - a.t);
        return {
          m: {
            east: a.m.east + (b.m.east - a.m.east) * f,
            north: a.m.north + (b.m.north - a.m.north) * f,
          },
          altFt: a.altFt + (b.altFt - a.altFt) * f,
        };
      }
    }
    return { m: lastS.m, altFt: lastS.altFt };
  }

  private horizonM(cfg: Config): number {
    return horizonRadiusM(cfg.radiusMiles);
  }

  /** Azimuth fallback when an aircraft is directly overhead (zenith singularity). */
  private fallbackAz(tr: Track): number | undefined {
    return tr.ac.track ?? tr.history[tr.history.length - 1]?.track;
  }

  private toPoint(
    sample: GroundSample,
    cfg: Config,
    proj: ProjOpts,
    tr?: Track,
  ): Point {
    return projectAircraft(
      sample,
      cfg.projectionMode,
      proj,
      this.horizonM(cfg),
      tr ? this.fallbackAz(tr) : undefined,
    );
  }

  private draw(): void {
    const cfg = this.getConfig();
    const now = performance.now();
    const frameDt = this.prevFrame ? (now - this.prevFrame) / 1000 : 0.016;
    this.prevFrame = now;
    this.lastFrameDt = frameDt;
    this.frameT = now / 1000;

    if (this.canvas.clientWidth !== this.w || this.canvas.clientHeight !== this.h) {
      this.resize();
    }

    const pxPerM = pxPerMeter(this.w, this.h, cfg.radiusMiles);
    const proj: ProjOpts = {
      rotationDeg: cfg.rotationDeg,
      mirrorX: cfg.mirrorX,
      mirrorY: cfg.mirrorY,
      pxPerM,
      screenW: this.w,
      screenH: this.h,
    };

    this.satPickables = [];
    this.updateSky(cfg, now);
    this.drawBackdrop(cfg, proj);
    this.drawSatellites(cfg, proj);

    const tt = now - RENDER_DELAY_MS;
    const visible: Visible[] = [];

    for (const [hex, tr] of this.tracks) {
      let stale = (now - tr.lastSeen) / 1000;
      if (this.sourceDownAt !== null) {
        // Outage: hold staleness at its value when the source went down, so
        // planes dim in place instead of vanishing. A hard cap still clears
        // the sky if the source stays dead — frozen planes stop being true.
        const downFor = (now - this.sourceDownAt) / 1000;
        stale = Math.max(0, stale - downFor);
        if ((now - tr.lastSeen) / 1000 > Math.max(cfg.staleSec, 90)) {
          this.tracks.delete(hex);
          continue;
        }
      }
      if (stale > cfg.staleSec) {
        this.tracks.delete(hex);
        continue;
      }
      // Trim history to the trail window (+ a little headroom for interp).
      const keep = Math.max(cfg.trailSeconds, 6) * 1000 + 4000;
      while (tr.history.length > 2 && now - tr.history[0].t > keep) tr.history.shift();

      // Fade in on spawn, fade out as it goes stale.
      const target = stale > cfg.staleSec * 0.5 ? 0 : 1;
      tr.life += (target - tr.life) * Math.min(1, frameDt * 3.5);

      if (!tr.hasPos) continue;
      const sample = this.sampleAt(tr, tt, cfg);
      if (!sample) continue;

      const rangeMi = metersToMiles(rangeMeters(sample.m));
      if (rangeMi > cfg.radiusMiles * 1.08) continue;

      const sky =
        cfg.projectionMode === "sky"
          ? groundToSkyAngles(sample.m, sample.altFt, this.fallbackAz(tr))
          : null;
      const p = this.toPoint(sample, cfg, proj, tr);
      // Ease the glyph toward its target heading (shortest arc) so once-a-fix
      // track changes read as a turn, not a snap (#61).
      const headingRaw = this.screenHeading(tr, tt, cfg, proj);
      const prevHeading = tr.headingSmooth ?? headingRaw;
      const arc = ((headingRaw - prevHeading + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
      const heading = prevHeading + arc * Math.min(1, frameDt * 6);
      tr.headingSmooth = heading;
      const edgeFade =
        cfg.projectionMode === "sky" && sky
          ? clamp01(sky.elev / 6) * clamp01((cfg.radiusMiles - rangeMi) / (cfg.radiusMiles * 0.14))
          : clamp01((cfg.radiusMiles - rangeMi) / (cfg.radiusMiles * 0.14));
      const alpha = clamp01(edgeFade) * tr.life * cfg.brightness;
      const alt = sample.altFt;
      const color = cfg.altitudeColor ? altRamp(alt) : hexToRgb(cfg.palette.glyph);
      const emergency = cfg.highlightEmergency && !!tr.ac.squawk && EMERGENCY_SQUAWKS.has(tr.ac.squawk);
      const sizeScale =
        cfg.projectionMode === "sky" && sky ? skyGlyphScale(sky.slantM) : 1;

      visible.push({ tr, sample, sky, p, heading, rangeMi, alpha, color, emergency, sizeScale });
    }

    // Nearest last so it paints on top.
    visible.sort((a, b) => b.rangeMi - a.rangeMi);

    this.lastAlpha.clear();
    for (const v of visible) this.lastAlpha.set(v.tr.ac.hex, v.alpha);

    this.lastPickables = visible.map((v) => ({
      id: v.tr.ac.hex,
      kind: "aircraft" as const,
      x: v.p.x,
      y: v.p.y,
      ac: v.tr.ac,
    }));

    // Trails + glyphs for everyone.
    if (cfg.showDestArc) for (const v of visible) this.drawDestArc(cfg, proj, v);
    for (const v of visible) this.drawTrail(cfg, proj, v, tt);
    for (const v of visible) this.drawGlyph(cfg, v);

    // Labels: nearest are at the END after the sort.
    const byNear = [...visible].reverse(); // nearest first
    this.drawLabels(cfg, byNear);

    if (cfg.theme === "focus" && byNear.length) this.drawDetailPanel(cfg, byNear[0]);
  }

  /**
   * Run `draw` with the canvas rotated by `labelRotationDeg` around an anchor,
   * so text reads upright from where the viewer lies without moving the field.
   */
  private withLabelRotation(cfg: Config, ax: number, ay: number, draw: () => void): void {
    if (!cfg.labelRotationDeg) {
      draw();
      return;
    }
    const ctx = this.ctx;
    ctx.save();
    ctx.translate(ax, ay);
    ctx.rotate((cfg.labelRotationDeg * Math.PI) / 180);
    ctx.translate(-ax, -ay);
    draw();
    ctx.restore();
  }

  private screenHeading(tr: Track, tt: number, cfg: Config, proj: ProjOpts): number {
    // Reported ground track first: it's transponder-smoothed and stays stable
    // even when the aircraft barely moves on screen. Slow GA traffic at a wide
    // radius covers well under a pixel in this ±400 ms window, so a heading
    // derived from screen positions is atan2 of fix noise — the glyph spins
    // like a radar sweep (#61). Projecting a dead-reckoned point through the
    // same transform keeps rotation/mirror/sky-dome handling intact.
    const mid = this.sampleAt(tr, tt, cfg);
    const track = this.fallbackAz(tr);
    if (mid && track != null) {
      const ahead = deadReckon(mid.m, track, 120, 1);
      const p0 = this.toPoint(mid, cfg, proj, tr);
      const p1 = this.toPoint({ m: ahead, altFt: mid.altFt }, cfg, proj, tr);
      return Math.atan2(p1.y - p0.y, p1.x - p0.x);
    }
    // No reported track anywhere in history: fall back to screen motion, but
    // only over a baseline long enough that position jitter can't dominate.
    const a = this.sampleAt(tr, tt - 400, cfg);
    const b = this.sampleAt(tr, tt + 400, cfg);
    if (a && b) {
      const pa = this.toPoint(a, cfg, proj, tr);
      const pb = this.toPoint(b, cfg, proj, tr);
      if (Math.hypot(pb.x - pa.x, pb.y - pa.y) > 2) {
        return Math.atan2(pb.y - pa.y, pb.x - pa.x);
      }
    }
    return 0;
  }

  // --- overlays: whisper-quiet rings + compass ---
  private drawOverlays(cfg: Config, proj: ProjOpts): void {
    const ctx = this.ctx;
    const cx = this.w / 2;
    const cy = this.h / 2;
    const hM = this.horizonM(cfg);
    const skyMode = cfg.projectionMode === "sky";

    if (cfg.rangeRings) {
      ctx.save();
      if (skyMode) {
        // Elevation contours on the look-up dome (15° … 75° above horizon).
        for (const elev of [15, 30, 45, 60, 75]) {
          const r = (1 - elev / 90) * hM * proj.pxPerM;
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.strokeStyle = rgba(hexToRgb(cfg.palette.grid), (0.22 + elev / 300) * cfg.brightness);
          ctx.lineWidth = 1;
          ctx.setLineDash(elev === 45 ? [] : [2, 8]);
          ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.font = `300 9px ${cfg.fonts.mono}`;
        ctx.fillStyle = rgba(hexToRgb(cfg.palette.text), 0.22 * cfg.brightness);
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        for (const elev of [30, 60]) {
          const r = (1 - elev / 90) * hM * proj.pxPerM;
          ctx.fillText(`${elev}°`, cx + r + 4, cy);
        }
      } else {
        for (let step = 1; step <= Math.floor(convertDistance(cfg.radiusMiles, cfg.distanceUnit)); step++) {
          const r = step * (cfg.distanceUnit === "mi" ? MI_TO_M : KM_TO_M) * proj.pxPerM;
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.strokeStyle = rgba(hexToRgb(cfg.palette.grid), 0.5 * cfg.brightness);
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 7]);
          ctx.stroke();
        }
        ctx.setLineDash([]);
      }
      // Zenith mark.
      ctx.beginPath();
      ctx.arc(cx, cy, 2, 0, Math.PI * 2);
      ctx.fillStyle = rgba(hexToRgb(cfg.palette.grid), 0.7 * cfg.brightness);
      ctx.fill();
      ctx.restore();
    }

    if (cfg.compass) {
      ctx.save();
      ctx.font = `300 12px ${cfg.fonts.label}`;
      ctx.fillStyle = rgba(hexToRgb(cfg.palette.text), 0.32 * cfg.brightness);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      try {
        ctx.letterSpacing = "3px";
      } catch {
        /* older browsers */
      }
      for (const [label, deg] of [["N", 0], ["E", 90], ["S", 180], ["W", 270]] as [string, number][]) {
        const p = skyMode
          ? projectSkyPoint(deg, 1.5, proj, hM)
          : project(
              {
                east: Math.sin((deg * Math.PI) / 180) * 1e6,
                north: Math.cos((deg * Math.PI) / 180) * 1e6,
              },
              { ...proj, pxPerM: (Math.min(this.w, this.h) / 2) * 0.965 / 1e6 },
            );
        this.withLabelRotation(cfg, p.x, p.y, () => ctx.fillText(label, p.x, p.y));
      }
      try {
        ctx.letterSpacing = "0px";
      } catch {
        /* noop */
      }
      ctx.restore();
    }
  }

  // --- airport: runways at true geographic position ---
  private drawAirport(cfg: Config, proj: ProjOpts): void {
    const ctx = this.ctx;
    const rwyRgb: [number, number, number] = [150, 180, 220];
    {
      const ap = cfg.airport;
      let cx = 0;
      let cy = 0;
      let n = 0;
      for (const r of ap.runways) {
        const a = this.toScreen(r.le, cfg, proj);
        const b = this.toScreen(r.he, cfg, proj);
        // True runway width in px, nudged up a touch so it stays legible.
        const wpx = Math.max(2.5, r.widthFt * FT_TO_M * proj.pxPerM * 1.4);

        ctx.save();
        ctx.lineCap = "butt";
        // Asphalt body.
        ctx.strokeStyle = rgba(rwyRgb, 0.16 * cfg.brightness);
        ctx.lineWidth = wpx;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        // Dashed centerline.
        ctx.strokeStyle = rgba([210, 226, 255], 0.22 * cfg.brightness);
        ctx.lineWidth = 1;
        ctx.setLineDash([6, 6]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        ctx.restore();

        cx += (a.x + b.x) / 2;
        cy += (a.y + b.y) / 2;
        n++;
      }
      // Airport label at the runway centroid.
      if (n) {
        cx /= n;
        cy /= n;
        ctx.save();
        ctx.font = `300 13px ${cfg.fonts.label}`;
        ctx.fillStyle = rgba(rwyRgb, 0.5 * cfg.brightness);
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        try {
          ctx.letterSpacing = "4px";
        } catch {
          /* noop */
        }
        ctx.fillText(ap.name, cx, cy);
        try {
          ctx.letterSpacing = "0px";
        } catch {
          /* noop */
        }
        ctx.restore();
      }
    }
  }

  private toScreen(ll: [number, number], cfg: Config, proj: ProjOpts, altFt = 0): Point {
    const sample: GroundSample = {
      m: llToMeters(ll[0], ll[1], cfg.centerLat, cfg.centerLon),
      altFt,
    };
    return this.toPoint(sample, cfg, proj);
  }

  // --- sky layer (sun / moon / stars / satellites) ---
  private updateSky(cfg: Config, now: number): void {
    const wantStatic = cfg.showStars || cfg.showSun || cfg.showMoon || cfg.showPlanets;
    const staticKey = wantStatic
      ? `${cfg.centerLat},${cfg.centerLon},${cfg.skyTimeOffsetMin},${cfg.starMagLimit},${+cfg.showStars},${+cfg.showSun},${+cfg.showMoon},${+cfg.showPlanets}`
      : "";
    if (!wantStatic) {
      if (this.staticSkyQueryKey !== "") {
        this.sky = { ...this.sky, sun: undefined, moon: undefined, stars: [], planets: [] };
        this.staticSkyQueryKey = "";
        this.staticSkyVersion++;
      }
    } else if (staticKey !== this.staticSkyQueryKey || now - this.staticSkyComputedAt >= 10_000) {
      this.staticSkyComputedAt = now;
      this.staticSkyQueryKey = staticKey;
      const date = new Date(Date.now() + cfg.skyTimeOffsetMin * 60000);
      const computed = computeSky(date, cfg.centerLat, cfg.centerLon, {
        sun: cfg.showSun,
        moon: cfg.showMoon,
        stars: cfg.showStars,
        satellites: false,
        planets: cfg.showPlanets,
        magLimit: cfg.starMagLimit,
        tles: [],
      });
      this.sky = {
        ...this.sky,
        sun: computed.sun,
        moon: computed.moon,
        stars: computed.stars,
        planets: computed.planets,
      };
      this.staticSkyVersion++;
    }

    if (!cfg.showSatellites) {
      if (this.sky.sats.length) this.sky = { ...this.sky, sats: [] };
      this.satsQueryKey = "";
      return;
    }
    const satsKey = `${cfg.centerLat},${cfg.centerLon},${cfg.skyTimeOffsetMin},${this.tlesVersion}`;
    if (satsKey !== this.satsQueryKey || now - this.satsComputedAt >= 300) {
      this.satsComputedAt = now;
      this.satsQueryKey = satsKey;
      const date = new Date(Date.now() + cfg.skyTimeOffsetMin * 60000);
      const computed = computeSky(date, cfg.centerLat, cfg.centerLon, {
        sun: false,
        moon: false,
        stars: false,
        satellites: true,
        planets: false,
        magLimit: cfg.starMagLimit,
        tles: this.tles,
      });
      this.sky = { ...this.sky, sats: computed.sats };
    }
  }

  private computeBackdropKey(cfg: Config): string {
    return [
      this.w,
      this.h,
      this.dpr,
      this.staticSkyVersion,
      cfg.palette.bg,
      cfg.palette.grid,
      cfg.palette.text,
      cfg.brightness,
      cfg.fonts.label,
      cfg.fonts.mono,
      cfg.centerLat,
      cfg.centerLon,
      cfg.radiusMiles,
      cfg.rotationDeg,
      +cfg.mirrorX,
      +cfg.mirrorY,
      cfg.labelRotationDeg,
      cfg.projectionMode,
      cfg.distanceUnit,
      +cfg.rangeRings,
      +cfg.compass,
      +cfg.showAirport,
      cfg.showAirport ? JSON.stringify(cfg.airport) : "",
      +cfg.showStars,
      +cfg.showSun,
      +cfg.showMoon,
      +cfg.showPlanets,
      cfg.starMagLimit,
      cfg.starLabelMagLimit,
      cfg.showStars ? JSON.stringify(cfg.constellations) : "",
    ].join("|");
  }

  private ensureBackdropCanvas(): boolean {
    const bw = Math.round(this.w * this.dpr);
    const bh = Math.round(this.h * this.dpr);
    if (bw <= 0 || bh <= 0) return false;
    if (!this.bgCanvas) {
      if (typeof document === "undefined" || typeof document.createElement !== "function") {
        return false;
      }
      const c = document.createElement("canvas");
      const ctx = c.getContext("2d");
      if (!ctx) return false;
      this.bgCanvas = c;
      this.bgCtx = ctx;
    }
    if (this.bgCanvas.width !== bw || this.bgCanvas.height !== bh) {
      this.bgCanvas.width = bw;
      this.bgCanvas.height = bh;
      this.backdropKey = "";
    }
    return this.bgCtx !== null;
  }

  private renderBackdropLayers(cfg: Config, proj: ProjOpts): void {
    const ctx = this.ctx;
    ctx.fillStyle = cfg.palette.bg;
    ctx.fillRect(0, 0, this.w, this.h);
    this.drawStaticSky(cfg, proj);
    this.drawOverlays(cfg, proj);
    if (cfg.showAirport) this.drawAirport(cfg, proj);
  }

  private drawBackdrop(cfg: Config, proj: ProjOpts): void {
    if (!this.ensureBackdropCanvas() || !this.bgCanvas || !this.bgCtx) {
      this.renderBackdropLayers(cfg, proj);
      return;
    }
    const key = this.computeBackdropKey(cfg);
    if (key !== this.backdropKey) {
      const prevCtx = this.ctx;
      this.ctx = this.bgCtx;
      try {
        this.bgCtx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        this.renderBackdropLayers(cfg, proj);
      } finally {
        this.ctx = prevCtx;
      }
      this.backdropKey = key;
    }
    this.ctx.drawImage(this.bgCanvas, 0, 0, this.w, this.h);
  }

  /** Place an (azimuth, altitude) sky point on the field. Zenith=center, horizon=edge. */
  private projectSky(az: number, alt: number, cfg: Config, proj: ProjOpts): Point {
    return projectSkyPoint(az, alt, proj, this.horizonM(cfg));
  }

  private drawStaticSky(cfg: Config, proj: ProjOpts): void {
    const ctx = this.ctx;
    const b = cfg.brightness;
    const skyLabels: SkyLabelEntry[] = [];

    // Asterism lines (faint) — need star screen points by id.
    if (cfg.showStars && this.sky.stars.length) {
      const pts = new Map<string, Point>();
      for (const s of this.sky.stars) {
        if (s.id) pts.set(s.id, this.projectSky(s.az, s.alt, cfg, proj));
      }
      ctx.save();
      ctx.strokeStyle = `rgba(150,170,220,${0.14 * b})`;
      ctx.lineWidth = 1;
      for (const [a, c] of visibleAsterisms(cfg.constellations)) {
        const pa = pts.get(a);
        const pc = pts.get(c);
        if (pa && pc) {
          ctx.beginPath();
          ctx.moveTo(pa.x, pa.y);
          ctx.lineTo(pc.x, pc.y);
          ctx.stroke();
        }
      }
      ctx.restore();

      // Stars themselves, sized by magnitude (baked into the static backdrop
      // canvas so bright stars don't trigger per-frame shadowBlur work on Pi GPUs).
      for (const s of this.sky.stars) {
        const p = pts.get(s.id!)!;
        const mag = s.mag ?? 2;
        const size = starDrawSize(mag);
        const a = clamp01((2.8 - mag) / 3) * b * 0.9;
        ctx.beginPath();
        ctx.arc(p.x, p.y, size, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(214,224,255,${a})`;
        if (mag < 0.6) {
          ctx.shadowColor = `rgba(200,215,255,${a})`;
          ctx.shadowBlur = size * 3;
        }
        ctx.fill();
        ctx.shadowBlur = 0;
        if (mag < cfg.starLabelMagLimit && s.name) {
          skyLabels.push({
            p,
            name: s.name,
            color: "#AEB6C6",
            size,
            alpha: 0.5 * b,
            priority: mag,
          });
        }
      }
    }

    if (cfg.showMoon && this.sky.moon && this.sky.moon.alt > -2) {
      this.drawMoon(this.projectSky(this.sky.moon.az, this.sky.moon.alt, cfg, proj),
        this.sky.moon.illum ?? 1, this.sky.moon.waning ?? false, b);
    }
    if (cfg.showSun && this.sky.sun && this.sky.sun.alt > -2) {
      this.drawSun(this.projectSky(this.sky.sun.az, this.sky.sun.alt, cfg, proj), b);
    }
    if (cfg.showPlanets && this.sky.planets.length) {
      for (const pl of this.sky.planets) {
        const p = this.projectSky(pl.az, pl.alt, cfg, proj);
        const mag = pl.mag ?? 1;
        // Brighter planets (lower magnitude) read larger, with a soft glow.
        const size = planetDrawSize(mag);
        const col = PLANET_COLORS[pl.name ?? ""] ?? "230,224,205";
        ctx.beginPath();
        ctx.arc(p.x, p.y, size, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${col},${0.95 * b})`;
        if (mag < 0.5) {
          ctx.shadowColor = `rgba(${col},${b})`;
          ctx.shadowBlur = size * 2.5;
        }
        ctx.fill();
        ctx.shadowBlur = 0;
        if (pl.name) {
          skyLabels.push({
            p,
            name: pl.name,
            color: `rgb(${col})`,
            size,
            alpha: 0.7 * b,
            priority: mag,
          });
        }
      }
    }

    this.staticSkyLabelBoxes = skyLabels.length ? this.placeSkyLabels(skyLabels, cfg) : [];
  }

  private drawSatellites(cfg: Config, proj: ProjOpts): void {
    if (!cfg.showSatellites || !this.sky.sats.length) return;
    const ctx = this.ctx;
    const b = cfg.brightness;
    const satLabels: SkyLabelEntry[] = [];

    for (const sat of this.sky.sats) {
      const p = this.projectSky(sat.az, sat.alt, cfg, proj);
      const iss = sat.kind === "iss";
      const satId = sat.noradId ?? sat.name ?? `${sat.az.toFixed(1)},${sat.alt.toFixed(1)}`;
      const isActive = satId === this.hoveredId || satId === this.selectedId;

      this.satPickables.push({ id: satId, kind: "satellite", x: p.x, y: p.y, sat });

      const baseSize = iss ? 3 : 1.6;
      const hoverMul = this.easedScale(satId, isActive);
      const size = baseSize * hoverMul;
      const dotColor = isActive ? "255,255,255" : iss ? "140,255,214" : "170,205,255";

      ctx.beginPath();
      ctx.arc(p.x, p.y, size, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(${dotColor},${(iss || isActive ? 0.95 : 0.65) * b})`;
      if (iss || isActive) {
        ctx.shadowColor = `rgba(${dotColor},${b})`;
        ctx.shadowBlur = isActive ? 12 : 10;
      }
      ctx.fill();
      ctx.shadowBlur = 0;

      const labelColor = isActive ? "#FFFFFF" : iss ? "#8CFFD6" : "#AEB6C6";
      if (iss) {
        satLabels.push({
          p,
          name: "ISS",
          color: labelColor,
          size,
          alpha: 0.9 * b,
          priority: -1,
        });
      } else if (cfg.satelliteLabels && sat.name) {
        satLabels.push({
          p,
          name: sat.name,
          color: labelColor,
          size,
          alpha: 0.6 * b,
          priority: 5,
        });
      }
    }

    if (satLabels.length) this.placeSkyLabels(satLabels, cfg, this.staticSkyLabelBoxes);
  }

  private drawSun(p: Point, b: number): void {
    const ctx = this.ctx;
    ctx.save();
    const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, 26);
    g.addColorStop(0, `rgba(255,210,120,${0.9 * b})`);
    g.addColorStop(0.4, `rgba(255,180,80,${0.4 * b})`);
    g.addColorStop(1, "rgba(255,170,70,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 26, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = `rgba(255,224,150,${b})`;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawMoon(p: Point, illum: number, waning: boolean, b: number): void {
    const ctx = this.ctx;
    const r = 8;
    ctx.save();
    // Soft glow.
    const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r * 2.6);
    g.addColorStop(0, `rgba(220,228,245,${0.35 * b})`);
    g.addColorStop(1, "rgba(220,228,245,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r * 2.6, 0, Math.PI * 2);
    ctx.fill();
    // Dim full disc (earthshine).
    ctx.fillStyle = `rgba(64,72,90,${0.55 * b})`;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fill();
    // Lit region: bright limb semicircle + elliptical terminator.
    ctx.translate(p.x, p.y);
    ctx.scale(waning ? -1 : 1, 1); // bright limb on the right (waxing) / left (waning)
    const rx = r * (1 - 2 * illum); // >0 crescent, <0 gibbous, 0 = half
    ctx.beginPath();
    ctx.arc(0, 0, r, -Math.PI / 2, Math.PI / 2, false);
    ctx.ellipse(0, 0, Math.abs(rx), r, 0, Math.PI / 2, -Math.PI / 2, rx > 0);
    ctx.closePath();
    ctx.fillStyle = `rgba(232,238,250,${b})`;
    ctx.fill();
    ctx.restore();
  }

  private skyLabel(
    p: Point,
    text: string,
    cfg: Config,
    alpha: number,
    color = "#AEB6C6",
    align: CanvasTextAlign = "left",
  ): void {
    const ctx = this.ctx;
    this.withLabelRotation(cfg, p.x, p.y, () => {
      ctx.save();
      ctx.font = `300 10px ${cfg.fonts.label}`;
      ctx.fillStyle = color;
      ctx.globalAlpha = alpha;
      ctx.textAlign = align;
      ctx.textBaseline = "middle";
      try {
        ctx.letterSpacing = "1px";
      } catch {
        /* noop */
      }
      const tx = align === "right" ? p.x - 5 : align === "center" ? p.x : p.x + 5;
      ctx.fillText(text, tx, p.y);
      try {
        ctx.letterSpacing = "0px";
      } catch {
        /* noop */
      }
      ctx.restore();
    });
  }

  private measureSkyLabel(text: string, cfg: Config): { w: number; h: number } {
    const ctx = this.ctx;
    ctx.font = `300 10px ${cfg.fonts.label}`;
    try {
      ctx.letterSpacing = "1px";
    } catch {
      /* noop */
    }
    const w = ctx.measureText(text).width;
    try {
      ctx.letterSpacing = "0px";
    } catch {
      /* noop */
    }
    return { w: w + 2, h: 12 };
  }

  private skyLabelBox(
    anchor: Point,
    w: number,
    h: number,
    align: CanvasTextAlign,
  ): { x: number; y: number; w: number; h: number } {
    let x: number;
    if (align === "right") x = anchor.x - 5 - w;
    else if (align === "center") x = anchor.x - w / 2;
    else x = anchor.x + 5;
    return { x, y: anchor.y - h / 2, w, h };
  }

  /** Candidate label positions at a fixed gap from the object edge. */
  private skyLabelSlots(
    p: Point,
    size: number,
    h: number,
  ): { anchor: Point; align: CanvasTextAlign }[] {
    const g = SKY_LABEL_GAP;
    const r = size + g;
    const d = r * Math.SQRT1_2;
    const v = r + h / 2;
    const far = r + h + g;
    const farD = far * Math.SQRT1_2;

    return [
      { anchor: { x: p.x + d, y: p.y - d }, align: "left" },
      { anchor: { x: p.x + d, y: p.y + d }, align: "left" },
      { anchor: { x: p.x - d, y: p.y - d }, align: "right" },
      { anchor: { x: p.x - d, y: p.y + d }, align: "right" },
      { anchor: { x: p.x, y: p.y - v }, align: "center" },
      { anchor: { x: p.x, y: p.y + v }, align: "center" },
      { anchor: { x: p.x + farD, y: p.y - farD }, align: "left" },
      { anchor: { x: p.x - farD, y: p.y - farD }, align: "right" },
    ];
  }

  /** Place sky-object labels so they never overlap each other. */
  private placeSkyLabels(
    entries: SkyLabelEntry[],
    cfg: Config,
    initialPlaced: { x: number; y: number; w: number; h: number }[] = [],
  ): { x: number; y: number; w: number; h: number }[] {
    const placed: { x: number; y: number; w: number; h: number }[] = [...initialPlaced];
    const onScreen = (b: { x: number; y: number; w: number; h: number }) =>
      b.x >= 6 && b.x + b.w <= this.w - 6 && b.y >= 6 && b.y + b.h <= this.h - 6;

    const sorted = [...entries].sort((a, b) => a.priority - b.priority);

    for (const entry of sorted) {
      const { w, h } = this.measureSkyLabel(entry.name, cfg);
      type Slot = { anchor: Point; align: CanvasTextAlign };
      const slots: Slot[] = this.skyLabelSlots(entry.p, entry.size, h);

      let chosen: Slot | null = null;
      for (const slot of slots) {
        const box = this.skyLabelBox(slot.anchor, w, h, slot.align);
        if (onScreen(box) && !this.collides(box, placed)) {
          chosen = slot;
          placed.push(box);
          break;
        }
      }
      if (!chosen) {
        let slot = slots[0];
        let box = this.skyLabelBox(slot.anchor, w, h, slot.align);
        for (let k = 0; k < 10 && (this.collides(box, placed) || !onScreen(box)); k++) {
          slot = {
            anchor: { x: slot.anchor.x, y: slot.anchor.y - (h + SKY_LABEL_GAP) },
            align: slot.align,
          };
          box = this.skyLabelBox(slot.anchor, w, h, slot.align);
        }
        chosen = slot;
        placed.push(box);
      }
      this.skyLabel(chosen.anchor, entry.name, cfg, entry.alpha, entry.color, chosen.align);
    }
    return placed;
  }

  // --- window to elsewhere: faint arc toward destination ---
  private drawDestArc(cfg: Config, proj: ProjOpts, v: Visible): void {
    const ac = v.tr.ac;
    if (ac.lat == null || ac.lon == null || ac.destLat == null || ac.destLon == null) return;
    if (!routePlausible(ac, cfg)) return;

    const ctx = this.ctx;
    const destAz = bearing(ac.lat, ac.lon, ac.destLat, ac.destLon);
    const pts: Point[] = [v.p];

    if (cfg.projectionMode === "sky" && v.sky) {
      // Curve along the dome from the aircraft's sky position toward the
      // destination azimuth at the horizon — a realistic look-up great-circle hint.
      const steps = 10;
      for (let i = 1; i <= steps; i++) {
        const f = i / steps;
        const az = lerpAzimuth(v.sky.az, destAz, f);
        const elev = v.sky.elev * (1 - f * f);
        pts.push(this.projectSky(az, elev, cfg, proj));
      }
    } else {
      const brg = destAz * DEG;
      const stepM = this.horizonM(cfg) * 0.5;
      const ahead = project(
        {
          east: v.sample.m.east + Math.sin(brg) * stepM,
          north: v.sample.m.north + Math.cos(brg) * stepM,
        },
        proj,
      );
      const dx = ahead.x - v.p.x;
      const dy = ahead.y - v.p.y;
      const len = Math.hypot(dx, dy) || 1;
      const L = Math.min(this.w, this.h) * 0.24;
      pts.push({ x: v.p.x + (dx / len) * L, y: v.p.y + (dy / len) * L });
    }

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (let i = 1; i < pts.length; i++) {
      const f = i / (pts.length - 1);
      ctx.strokeStyle = rgba(v.color, (0.34 - f * 0.28) * v.alpha);
      ctx.lineWidth = 1.4 - f * 0.5;
      ctx.setLineDash(f > 0.6 ? [2, 5] : []);
      ctx.beginPath();
      ctx.moveTo(pts[i - 1].x, pts[i - 1].y);
      ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
    }
    ctx.restore();
  }

  // --- comet trail ---
  private drawTrail(cfg: Config, proj: ProjOpts, v: Visible, tt: number): void {
    if (cfg.trailSeconds <= 0) return;
    const ctx = this.ctx;
    const h = v.tr.history;
    if (h.length < 2) return;

    // Build the polyline from real fixes within the window, ending at the head.
    const windowMs = cfg.trailSeconds * 1000;
    const pts: { p: Point; age: number }[] = [];
    for (const s of h) {
      if (s.t < tt - windowMs || s.t > tt) continue;
      const sample: GroundSample = { m: s.m, altFt: s.altFt };
      pts.push({
        p: this.toPoint(sample, cfg, proj, v.tr),
        age: (tt - s.t) / windowMs,
      });
    }
    pts.push({ p: v.p, age: 0 });
    if (pts.length < 2) return;

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const f = 1 - b.age; // 1 at head, 0 at tail
      const trailColor: [number, number, number] =
        v.tr.ac.hex === this.hoveredId || v.tr.ac.hex === this.selectedId
          ? [255, 255, 255]
          : v.color;
      ctx.strokeStyle = rgba(trailColor, 0.55 * f * v.alpha);
      ctx.lineWidth = 0.7 + 2.2 * f * (cfg.glyphSizePx / 14);
      ctx.beginPath();
      ctx.moveTo(a.p.x, a.p.y);
      ctx.lineTo(b.p.x, b.p.y);
      ctx.stroke();
    }
    ctx.restore();
  }

  // --- glyph: type-aware luminous silhouette ---
  private drawGlyph(cfg: Config, v: Visible): void {
    const ctx = this.ctx;
    const isActive = v.tr.ac.hex === this.hoveredId || v.tr.ac.hex === this.selectedId;
    const color = v.emergency
      ? hexToRgb(cfg.palette.warn)
      : isActive
        ? ([255, 255, 255] as [number, number, number])
        : v.color;
    const kind = classifyGlyph(v.tr.ac);
    const hoverMul = this.easedScale(v.tr.ac.hex, isActive);
    const s = cfg.glyphSizePx * GLYPH_SCALE[kind] * v.sizeScale * hoverMul;

    ctx.save();
    ctx.translate(v.p.x, v.p.y);
    ctx.rotate(v.heading + Math.PI / 2);

    // Soft halo — restrained so the silhouette reads as an aircraft.
    const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, s * 1.7);
    halo.addColorStop(0, rgba(color, 0.16 * v.alpha));
    halo.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, s * 1.7, 0, Math.PI * 2);
    ctx.fill();

    drawAircraftGlyph(ctx, kind, s, color, v.alpha, this.frameT, hexSeed(v.tr.ac.hex));
    ctx.restore();
  }

  // --- labels: restrained typography, nearest only ---
  private placedBoxes: { x: number; y: number; w: number; h: number }[] = [];

  private drawLabels(cfg: Config, nearestFirst: Visible[]): void {
    const limit =
      cfg.labelDensity === "all"
        ? nearestFirst.length
        : cfg.labelDensity === "nearestN"
          ? cfg.nearestN
          : 1;
    this.placedBoxes = [];
    for (let i = 0; i < Math.min(limit, nearestFirst.length); i++) {
      // Nearest labels brightest; gently dim further ones (but keep readable).
      const prom = 1 - i / Math.max(1, nearestFirst.length);
      this.drawLabel(cfg, nearestFirst[i], 0.7 + 0.3 * prom);
    }
  }

  private measureLabel(
    cfg: Config,
    lines: { text: string; kind: "title" | "sub" }[],
  ): { w: number; lh: number; h: number } {
    const ctx = this.ctx;
    const lh = 16;
    let w = 0;
    for (const ln of lines) {
      ctx.font = ln.kind === "title" ? `500 14px ${cfg.fonts.label}` : `400 11px ${cfg.fonts.label}`;
      try {
        ctx.letterSpacing = ln.kind === "title" ? "1.5px" : "0.5px";
      } catch {
        /* noop */
      }
      w = Math.max(w, ctx.measureText(ln.text).width);
    }
    try {
      ctx.letterSpacing = "0px";
    } catch {
      /* noop */
    }
    return { w: w + 2, lh, h: lines.length * lh };
  }

  private collides(
    b: { x: number; y: number; w: number; h: number },
    boxes: { x: number; y: number; w: number; h: number }[] = this.placedBoxes,
  ): boolean {
    const pad = 3;
    for (const p of boxes) {
      if (
        b.x - pad < p.x + p.w &&
        b.x + b.w + pad > p.x &&
        b.y - pad < p.y + p.h &&
        b.y + b.h + pad > p.y
      ) {
        return true;
      }
    }
    return false;
  }

  private drawLabel(cfg: Config, v: Visible, strength: number): void {
    const ctx = this.ctx;
    const lines = labelLines(cfg, v.tr.ac);
    if (!lines.length) return;
    const a = v.alpha * strength;
    if (a < 0.04) return;

    const { w, lh, h } = this.measureLabel(cfg, lines);

    const gap = cfg.glyphSizePx * 0.7 + 9;
    const onScreen = (b: { x: number; y: number; w: number; h: number }) =>
      b.x >= 6 && b.x + b.w <= this.w - 6 && b.y >= 6 && b.y + b.h <= this.h - 6;

    // Try four quadrants, then nudge downward, to avoid overlapping other labels.
    const candidates = [
      { x: v.p.x + gap, y: v.p.y - gap - h },
      { x: v.p.x + gap, y: v.p.y + gap },
      { x: v.p.x - gap - w, y: v.p.y - gap - h },
      { x: v.p.x - gap - w, y: v.p.y + gap },
    ];
    let box: { x: number; y: number; w: number; h: number } | null = null;
    for (const c of candidates) {
      const b = { x: c.x, y: c.y, w, h };
      if (onScreen(b) && !this.collides(b)) {
        box = b;
        break;
      }
    }
    if (!box) {
      let b = { x: v.p.x + gap, y: v.p.y - gap - h, w, h };
      for (let k = 0; k < 9 && (this.collides(b) || !onScreen(b)); k++) {
        b = { ...b, y: b.y + lh + 2 };
      }
      box = b;
    }
    box.x = Math.max(6, Math.min(box.x, this.w - 6 - w));
    box.y = Math.max(6, Math.min(box.y, this.h - 6 - h));
    this.placedBoxes.push(box);

    // Hairline leader from glyph to the nearest edge of the label.
    const anchorX = box.x + w / 2 < v.p.x ? box.x + w : box.x;
    const anchorY = Math.max(box.y, Math.min(v.p.y, box.y + h));
    // Rotate the whole label (leader + text) around the glyph so it reads
    // upright from where you lie, without disturbing the field.
    this.withLabelRotation(cfg, v.p.x, v.p.y, () => {
      ctx.save();
      ctx.strokeStyle = rgba(hexToRgb(cfg.palette.text), 0.24 * a);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(v.p.x, v.p.y);
      ctx.lineTo(anchorX, anchorY);
      ctx.stroke();

      ctx.textAlign = "left";
      ctx.textBaseline = "top";
      ctx.shadowColor = "rgba(0,0,0,0.9)";
      ctx.shadowBlur = 6;
      ctx.strokeStyle = rgba(hexToRgb(cfg.palette.bg), a);
      ctx.lineWidth = 3;
      ctx.lineJoin = "round";

      let y = box.y;
      let lastLineKind;
      for (const ln of lines) {
        if (ln.kind === "title") {
          ctx.font = `500 14px ${cfg.fonts.label}`;
          ctx.fillStyle = rgba([245, 247, 255], a);
          try {
            ctx.letterSpacing = "1.5px";
          } catch {
            /* noop */
          }
        } else {
          ctx.font = `400 11px ${cfg.fonts.label}`;
          ctx.fillStyle = rgba(hexToRgb(cfg.palette.text), 0.82 * a);
          try {
            ctx.letterSpacing = "0.5px";
          } catch {
            /* noop */
          }
        }

        // after drawing the title we need a to draw further down for the following line (due to the larger font size of the title)
        y += lastLineKind === "title" ? lh + 2 : lh;

        ctx.strokeText(ln.text, box.x, y);
        ctx.fillText(ln.text, box.x, y);

        lastLineKind = ln.kind;
      }

      try {
        ctx.letterSpacing = "0px";
      } catch {
        /* noop */
      }
      ctx.restore();
    });
  }

  private drawDetailPanel(cfg: Config, v: Visible): void {
    const ac = v.tr.ac;
    const x = 40;
    const y = this.h - 120;
    this.withLabelRotation(cfg, x, y, () => this.drawDetailPanelText(cfg, v, ac, x, y));
  }

  private drawDetailPanelText(cfg: Config, v: Visible, ac: Aircraft, x: number, y: number): void {
    const ctx = this.ctx;
    ctx.save();

    ctx.shadowColor = "rgba(0,0,0,0.9)";
    ctx.shadowBlur = 10;
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.strokeStyle = rgba(hexToRgb(cfg.palette.bg), v.alpha);
    ctx.lineWidth = 3;
    ctx.lineJoin = "round";
    try {
      ctx.letterSpacing = "2px";
    } catch {
      /* noop */
    }

    const flightText = ac.flight ?? ac.hex.toUpperCase();
    ctx.font = `300 34px ${cfg.fonts.label}`;
    ctx.fillStyle = rgba([245, 247, 255], v.alpha);
    ctx.strokeText(flightText, x, y);
    ctx.fillText(flightText, x, y);
    try {
      ctx.letterSpacing = "0.5px";
    } catch {
      /* noop */
    }

    ctx.font = `400 15px ${cfg.fonts.label}`;
    ctx.fillStyle = rgba(hexToRgb(cfg.palette.text), 0.85 * v.alpha);
    const dpAlt = ac.altBaro ?? ac.altGeom;
    const bits = [
      ac.airline,
      ac.typeName ?? ac.typeCode,
      ac.onGround ? "on ground" : dpAlt != null ? formatAltitude(dpAlt, cfg.altitudeUnit) : null,
      ac.gs != null ? formatSpeed(ac.gs, cfg.speedUnit) : null,
      ac.origin && ac.destination && routePlausible(ac, cfg) ? `${ac.origin} → ${ac.destination}` : null,
    ].filter(Boolean);

    const detailText = bits.join("    ·    ");
    ctx.strokeText(detailText, x, y + 26);
    ctx.fillText(detailText, x, y + 26);
    try {
      ctx.letterSpacing = "0px";
    } catch {
      /* noop */
    }

    ctx.restore();
  }
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/** Stable per-aircraft phase offset (0..2π) so props/rotors aren't all in sync. */
function hexSeed(hex: string): number {
  let n = 0;
  for (let i = 0; i < hex.length; i++) n = (n * 31 + hex.charCodeAt(i)) % 360;
  return (n / 360) * Math.PI * 2;
}

/** Civil local time at a place as HH:MM (real timezone incl. DST). Falls
 *  back to longitude-based mean solar time if the tz lookup fails — solar
 *  time can read ~an hour off the wall clock (#25). */
function localTimeAt(lat: number, lon: number): string {
  try {
    const tz = tzLookup(lat, lon);
    return new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: tz,
    });
  } catch {
    const now = new Date();
    const utcMin = now.getUTCHours() * 60 + now.getUTCMinutes();
    let m = (utcMin + (lon / 15) * 60) % 1440;
    if (m < 0) m += 1440;
    const hh = Math.floor(m / 60);
    const mm = Math.floor(m % 60);
    return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const m = hex.replace("#", "");
  const n = m.length === 3 ? m.split("").map((c) => c + c).join("") : m;
  const int = parseInt(n, 16);
  return [(int >> 16) & 255, (int >> 8) & 255, int & 255];
}
