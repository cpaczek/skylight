// WebSocket hub: tracks connected clients (display + control panels),
// broadcasts config / aircraft / status, and applies inbound config commands.

import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "node:http";
import type {
  ClientMessage,
  ServerMessage,
  Config,
  Aircraft,
  GroundAircraft,
  SourceStatus,
} from "@shared/index.js";
import { ConfigValidationError, type ConfigStore } from "./config-store.js";

export interface HubDeps {
  store: ConfigStore;
  getSnapshot: () => { now: number; aircraft: Aircraft[] };
  getStatus: () => SourceStatus;
  /** Latest SFO surface snapshot (null until the first successful poll). */
  getSfoGround?: () => { at: number; aircraft: GroundAircraft[] } | null;
  /** Browser Origin check — defends against cross-site WebSocket hijack.
   *  Receives the raw Origin header value (undefined for non-browser clients). */
  isOriginAllowed?: (origin: string | undefined) => boolean;
}

const MAX_BUFFERED_BYTES = 1024 * 1024;
const HEARTBEAT_MS = 30_000;

export class Hub {
  private wss: WebSocketServer;
  private clients = new Set<WebSocket>();
  private alive = new WeakSet<WebSocket>();
  private heartbeat: ReturnType<typeof setInterval>;

  constructor(server: Server, private deps: HubDeps) {
    const allowOrigin = deps.isOriginAllowed ?? (() => true);
    this.wss = new WebSocketServer({
      server,
      path: "/ws",
      maxPayload: 256 * 1024,
      verifyClient: (info, cb) => {
        const origin = info.origin || info.req.headers.origin;
        if (allowOrigin(origin as string | undefined)) {
          cb(true);
        } else {
          cb(false, 403, "Forbidden: Origin not in allowlist");
        }
      },
    });
    this.wss.on("connection", (ws) => this.onConnect(ws));

    this.heartbeat = setInterval(() => {
      for (const ws of this.clients) {
        if (!this.alive.has(ws)) {
          ws.terminate();
          this.clients.delete(ws);
          continue;
        }
        this.alive.delete(ws);
        try {
          ws.ping();
        } catch {
          ws.terminate();
          this.clients.delete(ws);
        }
      }
    }, HEARTBEAT_MS);
    this.heartbeat.unref?.();

    // Push config changes from any source (REST or another WS client).
    deps.store.subscribe((config) => this.broadcast({ type: "config", config }));
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const ws of this.clients) {
      try { ws.close(); } catch { /* ignore */ }
    }
    this.clients.clear();
    this.wss.close();
  }

  private onConnect(ws: WebSocket): void {
    this.clients.add(ws);
    this.alive.add(ws);
    ws.on("pong", () => this.alive.add(ws));

    // Prime the new client with current state.
    this.send(ws, { type: "config", config: this.deps.store.get() });
    const snap = this.deps.getSnapshot();
    this.send(ws, { type: "aircraft", now: snap.now, aircraft: snap.aircraft });
    this.send(ws, { type: "status", status: this.deps.getStatus() });
    const ground = this.deps.getSfoGround?.();
    if (ground) {
      this.send(ws, { type: "sfoGround", at: ground.at, aircraft: ground.aircraft });
    }

    ws.on("message", (raw) => this.onMessage(ws, raw.toString()));
    ws.on("close", () => this.clients.delete(ws));
    ws.on("error", () => this.clients.delete(ws));
  }

  private onMessage(ws: WebSocket, raw: string): void {
    let msg: ClientMessage;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as ClientMessage;
    } catch {
      return;
    }
    switch (msg.type) {
      case "patchConfig":
        if (!msg.patch || typeof msg.patch !== "object" || Array.isArray(msg.patch)) return;
        this.writeConfig(ws, () => this.deps.store.patch(msg.patch)); // store.subscribe broadcasts
        break;
      case "setConfig":
        if (!msg.config || typeof msg.config !== "object" || Array.isArray(msg.config)) return;
        this.writeConfig(ws, () => this.deps.store.set(msg.config));
        break;
      case "resetConfig":
        this.deps.store.reset();
        break;
      case "hello":
        break;
    }
  }

  broadcastAircraft(now: number, aircraft: Aircraft[]): void {
    this.broadcast({ type: "aircraft", now, aircraft });
  }
  broadcastStatus(status: SourceStatus): void {
    this.broadcast({ type: "status", status });
  }
  broadcastSfoGround(at: number, aircraft: GroundAircraft[]): void {
    this.broadcast({ type: "sfoGround", at, aircraft });
  }
  broadcastConfig(config: Config): void {
    this.broadcast({ type: "config", config });
  }

  private writeConfig(ws: WebSocket, write: () => void): void {
    try {
      write();
    } catch (err) {
      if (err instanceof ConfigValidationError) {
        this.send(ws, { type: "config", config: this.deps.store.get() });
        return;
      }
      throw err;
    }
  }

  private broadcast(msg: ServerMessage): void {
    const data = JSON.stringify(msg);
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < MAX_BUFFERED_BYTES) {
        ws.send(data);
      }
    }
  }
  private send(ws: WebSocket, msg: ServerMessage): void {
    if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < MAX_BUFFERED_BYTES) {
      ws.send(JSON.stringify(msg));
    }
  }
}
