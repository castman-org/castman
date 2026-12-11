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

class DiagnosticLogStore {
  private events: DiagLogEvent[] = [];
  private listeners = new Set<() => void>();

  record(level: DiagLogLevel, tag: string, msg: string, data?: unknown): void {
    const ev: DiagLogEvent = {
      ts: Date.now(),
      level,
      tag,
      msg,
      ...(data !== undefined ? { data } : {}),
    };
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS) {
      this.events.splice(0, this.events.length - MAX_EVENTS);
    }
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
    return this.events;
  }

  clear(): void {
    this.events = [];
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
    const slice = this.events.slice(-limit);
    return slice.map(formatDiagEventLine).join("\n");
  }

  async upload(payload: DiagUploadPayload): Promise<DiagUploadResult> {
    try {
      const deviceInfo =
        typeof navigator !== "undefined"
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
          events: this.events,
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
