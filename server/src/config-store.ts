// Persisted config store. Loads config.json (merged onto defaults), applies
// patches, persists to disk, and notifies subscribers (the WS hub).

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DEFAULT_CONFIG, mergeConfig, type Config } from "@shared/index.js";

type Listener = (config: Config) => void;
/** Config fields the control panel lets you point at an arbitrary host. */
const URL_FIELDS = ["radioUrl", "apiUrl"] as const;

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

export function isLocalJsonFileUrl(value: string): boolean {
  try {
    // Check raw input before WHATWG URL dot-segment normalization strips "..".
    const rawDecoded = decodeURIComponent(value);
    if (rawDecoded.includes("\0")) return false;
    if (rawDecoded.split(/[\\/]/).includes("..")) return false;
    const parsed = new URL(value);
    if (parsed.protocol !== "file:") return false;
    if (parsed.hostname && parsed.hostname !== "localhost") return false;
    const decoded = decodeURIComponent(parsed.pathname);
    if (decoded.includes("\0")) return false;
    if (!decoded.toLowerCase().endsWith(".json")) return false;
    if (decoded.split(/[\\/]/).includes("..")) return false;
    return true;
  } catch {
    return false;
  }
}

function validateUrlField(field: (typeof URL_FIELDS)[number], value: unknown): void {
  const error =
    field === "radioUrl"
      ? `${field} must be an http(s) URL or a local file://*.json path`
      : `${field} must be an http or https URL`;
  if (typeof value !== "string") {
    throw new ConfigValidationError(error);
  }

  try {
    // The api URL carries {lat}/{lon}/{r} placeholders; they are legal path
    // characters, so it parses fine unsubstituted.
    const { protocol } = new URL(value);
    if (protocol === "http:" || protocol === "https:") return;
    if (field === "radioUrl" && protocol === "file:" && isLocalJsonFileUrl(value)) return;
  } catch {
    // Fall through to the common validation error.
  }

  throw new ConfigValidationError(error);
}

function validateConfigWrite(config: Partial<Config>): void {
  if (!config) return;
  for (const field of URL_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(config, field)) {
      validateUrlField(field, config[field]);
    }
  }
}

export class ConfigStore {
  private config: Config;
  private listeners = new Set<Listener>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private path: string,
    private defaults: Config = DEFAULT_CONFIG,
  ) {
    this.config = defaults;
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.path, "utf8");
      this.config = mergeConfig(this.defaults, JSON.parse(raw) as Partial<Config>);
    } catch {
      this.config = this.defaults; // first run
    }
  }

  get(): Config {
    return this.config;
  }

  patch(patch: Partial<Config>): Config {
    validateConfigWrite(patch);
    this.config = mergeConfig(this.config, patch);
    this.emit();
    this.scheduleSave();
    return this.config;
  }

  set(config: Config): Config {
    validateConfigWrite(config);
    this.config = mergeConfig(this.defaults, config);
    this.emit();
    this.scheduleSave();
    return this.config;
  }

  reset(): Config {
    this.config = this.defaults;
    this.emit();
    this.scheduleSave();
    return this.config;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn(this.config);
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(), 400);
  }

  private async save(): Promise<void> {
    try {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(this.path, JSON.stringify(this.config, null, 2), "utf8");
    } catch (err) {
      console.error("[config] save failed:", err);
    }
  }
}
