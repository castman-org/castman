export type DiagLogLevel = "info" | "warn" | "error";

export interface DiagLogEvent {
  ts: number;
  level: DiagLogLevel;
  tag: string;
  msg: string;
  data?: unknown;
}

export interface DiagUploadPayload {
  roomId?: string;
  appVersion?: string;
  summary?: Record<string, unknown>;
}

export interface DiagUploadResult {
  ok: boolean;
  id?: string;
  uploadedAt?: string;
  error?: string;
}

const MAX_EVENTS = 500;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_BYTES = 384 * 1024;
const STORAGE_KEY = "niocast.diagnostics.v1";
const encoder = new TextEncoder();

export class DiagnosticLogStore {
  private events: DiagLogEvent[] = [];
  private rows: string[] = [];
  private bytes = 2;
  private listeners = new Set<() => void>();

  constructor() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
      if (!Array.isArray(saved)) return;
      const now = Date.now();
      for (const ev of saved.slice(-MAX_EVENTS)) {
        if (Number.isFinite(ev?.ts) && ev.ts > now - RETENTION_MS && ev.ts <= now &&
            typeof ev.msg === "string" && typeof ev.level === "string" &&
            typeof ev.tag === "string") this.append(ev);
      }
      if (saved.length !== this.events.length) this.persist();
    } catch { /* Storage may be unavailable or corrupt. */ }
  }

  private persist(): void {
    try {
      localStorage.setItem(STORAGE_KEY, "[" + this.rows.join(",") + "]");
    } catch { /* Keep the in-memory buffer even when storage is full. */ }
  }

  prune(now = Date.now()): void {
    if (!this.events.some(e => e.ts <= now - RETENTION_MS || e.ts > now)) return;
    const kept = this.events.filter(e => e.ts > now - RETENTION_MS && e.ts <= now);
    this.events = [];
    this.rows = [];
    this.bytes = 2;
    for (const ev of kept) this.append(ev);
    this.persist();
  }

  private append(ev: DiagLogEvent): void {
    let row: string;
    try {
      row = JSON.stringify(ev);
      if (encoder.encode(row).length > MAX_BYTES - 2) throw new Error("oversized entry");
    } catch {
      ev = { ts: ev.ts, level: "warn", tag: "diag", msg: "Skipped invalid or oversized event" };
      row = JSON.stringify(ev);
    }
    this.events.push(JSON.parse(row));
    this.rows.push(row);
    this.bytes += encoder.encode(row).length + 1;
    while (this.events.length > MAX_EVENTS || this.bytes > MAX_BYTES) {
      this.events.shift();
      this.bytes -= encoder.encode(this.rows.shift()!).length + 1;
    }
  }

  record(level: DiagLogLevel, tag: string, msg: string, data?: unknown): void {
    const ev: DiagLogEvent = {
      ts: Date.now(),
      level,
      tag,
      msg,
      ...(data !== undefined ? { data } : {}),
    };
    this.prune(ev.ts);
    this.append(ev);
    this.persist();
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // ignore listener errors
      }
    }
  }

  info(tag: string, msg: string, data?: unknown): void {
    this.record("info", tag, msg, data);
  }

  warn(tag: string, msg: string, data?: unknown): void {
    this.record("warn", tag, msg, data);
  }

  error(tag: string, msg: string, data?: unknown): void {
    this.record("error", tag, msg, data);
  }

  getEvents(): readonly DiagLogEvent[] {
    this.prune();
    return this.events;
  }

  clear(): void {
    this.events = [];
    this.rows = [];
    this.bytes = 2;
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* unavailable */ }
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // ignore
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  formatRecentText(limit = 80): string {
    const slice = this.getEvents().slice(-limit);
    return slice.map(formatDiagEventLine).join("\n");
  }

  async upload(payload: DiagUploadPayload): Promise<DiagUploadResult> {
    try {
      const deviceInfo =
        typeof navigator !== "undefined" && typeof window !== "undefined"
          ? `${navigator.userAgent} | screen=${window.screen?.width ?? 0}x${window.screen?.height ?? 0}`
          : "unknown";
      const res = await fetch("/api/diagnostics/logs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "web",
          roomId: payload.roomId,
          appVersion: payload.appVersion,
          deviceInfo,
          summary: payload.summary,
          events: this.getEvents(),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        id?: string;
        uploadedAt?: string;
        message?: string;
        error?: string;
      };
      if (!res.ok || !json.ok || !json.id) {
        return {
          ok: false,
          error: json.message || json.error || `HTTP ${res.status}`,
        };
      }
      return { ok: true, id: json.id, uploadedAt: json.uploadedAt };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export function formatDiagEventLine(ev: DiagLogEvent): string {
  const d = new Date(ev.ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  const levelMark = ev.level === "error" ? "E" : ev.level === "warn" ? "W" : "I";
  const dataStr = ev.data !== undefined ? ` ${JSON.stringify(ev.data)}` : "";
  return `${hh}:${mm}:${ss}.${ms} ${levelMark}/${ev.tag}: ${ev.msg}${dataStr}`;
}

export const webDiagLog = new DiagnosticLogStore();
