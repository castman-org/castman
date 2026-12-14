export type DiagLogLevel = "info" | "warn" | "error";

export interface DiagLogEvent {
  /** Last occurrence, also used for rolling expiry. */
  ts: number;
  firstTs?: number;
  count?: number;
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

const MAX_EVENTS = 10_000;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_BYTES = 3 * 1024 * 1024;
const LEGACY_KEY = "castman.diagnostics.v1";
const encoder = new TextEncoder();

class History {
  events: DiagLogEvent[] = [];
  sizes: number[] = [];
  bytes = 2;
  head = 1;

  append(event: DiagLogEvent): void {
    const prev = this.events.at(-1);
    let ev = event;
    if (prev && prev.level === ev.level && prev.tag === ev.tag && prev.msg === ev.msg &&
        ev.ts >= prev.ts && ev.ts - (prev.firstTs ?? prev.ts) < RETENTION_MS &&
        JSON.stringify(prev.data) === JSON.stringify(ev.data)) {
      ev = { ...ev, firstTs: prev.firstTs ?? prev.ts, count: (prev.count ?? 1) + (ev.count ?? 1) };
      this.events.pop();
      this.bytes -= this.sizes.pop()!;
    }
    const size = encoder.encode(JSON.stringify(ev)).length + 1;
    this.events.push(ev);
    this.sizes.push(size);
    this.bytes += size;
    this.trim(ev.ts);
  }

  trim(now: number): void {
    let n = 0;
    while (n < this.events.length && (this.events.length - n > MAX_EVENTS ||
      this.bytes > MAX_BYTES || this.events[n].ts <= now - RETENTION_MS)) {
      this.bytes -= this.sizes[n++];
    }
    if (n) {
      this.events.splice(0, n);
      this.sizes.splice(0, n);
      this.head += n;
    }
  }
}

// Key 0 holds the revision. Each batch replaces at most the previous tail
// plus new records, with expired keys removed in the same transaction.
class Journal {
  private history = new History();
  private revision = -1;
  private db: Promise<IDBDatabase>;

  constructor() {
    this.db = new Promise((resolve, reject) => {
      const request = indexedDB.open("castman_diagnostics", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("events");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
  }

  async update(batch: DiagLogEvent[], clear = false, legacy: DiagLogEvent[] = []): Promise<History> {
    const db = await this.db;
    return new Promise((resolve, reject) => {
      const tx = db.transaction("events", "readwrite");
      const store = tx.objectStore("events");
      const revision = store.get(0);
      tx.onabort = () => { this.revision = -1; reject(tx.error); };
      tx.oncomplete = () => resolve(this.history);
      revision.onsuccess = () => {
        const current = revision.result?.revision ?? 0;
        const apply = (saved?: DiagLogEvent[]) => {
          const now = Date.now();
          if (clear || saved) {
            this.history = new History();
            this.history.head = revision.result?.head ?? 1;
            if (!clear) {
              for (const ev of saved ?? []) {
                if (ev.ts > now - RETENTION_MS && ev.ts <= now) this.history.append(ev);
              }
            }
          }
          const h = this.history;
          const rebuild = clear || !current || (saved && saved.length !== h.events.length);
          if (rebuild) store.clear();
          this.revision = current;
          const start = h.head;
          const tail = rebuild ? start : start + h.events.length - 1;
          for (const ev of batch) h.append(ev);
          h.trim(now);
          if (h.head > start) store.delete(IDBKeyRange.bound(start, h.head - 1));
          if (rebuild || batch.length || h.head !== start) {
            for (let i = Math.max(0, tail - h.head); i < h.events.length; i++) {
              store.put(h.events[i], h.head + i);
            }
            this.revision = current + 1;
            store.put({ revision: this.revision, head: h.head }, 0);
          }
        };
        if (clear || current === this.revision) apply();
        else if (!current) apply(legacy);
        else {
          const rows = store.getAll(IDBKeyRange.lowerBound(1));
          rows.onsuccess = () => apply(rows.result);
        }
      };
    });
  }
}

export class DiagnosticLogStore {
  private history = new History();
  private journal?: Journal;
  private pending: DiagLogEvent[] = [];
  private scheduled = false;
  private cleared = false;
  private listeners = new Set<() => void>();
  readonly ready: Promise<void>;

  constructor() {
    let legacy: DiagLogEvent[] = [];
    try {
      const saved = JSON.parse(localStorage.getItem(LEGACY_KEY) ?? "[]");
      if (Array.isArray(saved)) {
        const now = Date.now();
        legacy = saved.filter(ev => ev?.ts > now - RETENTION_MS && ev.ts <= now &&
          typeof ev.msg === "string" && typeof ev.level === "string" && typeof ev.tag === "string");
        for (const ev of legacy) this.history.append(ev);
      }
    } catch { /* Inaccessible or corrupt legacy storage. */ }
    if (typeof indexedDB === "undefined") {
      this.ready = Promise.resolve();
      return;
    }
    this.journal = new Journal();
    this.ready = this.journal.update([], false, legacy).then(saved => {
      try { localStorage.removeItem(LEGACY_KEY); } catch { /* unavailable */ }
      if (this.cleared) return;
      this.history = new History();
      for (const ev of saved.events) this.history.append(ev);
      for (const ev of this.pending) this.history.append(ev);
      this.notify();
    }).catch(() => { this.journal = undefined; this.pending = []; });
  }

  private scheduleWrite(): void {
    if (!this.journal || this.scheduled) return;
    this.scheduled = true;
    void this.ready.then(async () => {
      this.scheduled = false;
      const batch = this.pending;
      this.pending = [];
      const clear = this.cleared;
      this.cleared = false;
      try { await this.journal?.update(batch, clear); }
      catch { this.journal = undefined; } // Continue collecting in memory.
    });
  }

  prune(now = Date.now()): void {
    const before = this.history.head;
    this.history.trim(now);
    if (before !== this.history.head) this.scheduleWrite();
  }

  record(level: DiagLogLevel, tag: string, msg: string, data?: unknown): void {
    const ts = Date.now();
    let ev: DiagLogEvent;
    try {
      const row = JSON.stringify({ ts, level, tag, msg, data });
      if (encoder.encode(row).length > MAX_BYTES - 100) throw new Error("oversized");
      ev = JSON.parse(row);
    } catch {
      ev = { ts, level: "warn", tag: "diag", msg: "Skipped invalid or oversized event" };
    }
    this.history.append(ev);
    if (this.journal) {
      this.pending.push(ev);
      this.scheduleWrite();
    }
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* isolated UI observer */ }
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
    return this.history.events;
  }

  clear(): void {
    this.history = new History();
    this.pending = [];
    this.cleared = true;
    try { localStorage.removeItem(LEGACY_KEY); } catch { /* unavailable */ }
    this.scheduleWrite();
    this.notify();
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
      await this.ready;
      // Read after queued transactions, including writes made by other tabs.
      const saved = await this.journal?.update([]).catch(() => undefined);
      const deviceInfo =
        typeof navigator !== "undefined" && typeof window !== "undefined"
          ? `${navigator.userAgent} | screen=${window.screen?.width ?? 0}x${window.screen?.height ?? 0}`
          : "unknown";
      const body = JSON.stringify({
        source: "web", roomId: payload.roomId, appVersion: payload.appVersion,
        deviceInfo, summary: payload.summary, events: saved?.events ?? this.getEvents(),
      });
      const gzip = typeof CompressionStream !== "undefined";
      const res = await fetch("/api/diagnostics/logs", {
        method: "POST",
        headers: { "Content-Type": gzip ? "application/gzip" : "application/json" },
        body: gzip ? await new Response(new Blob([body]).stream().pipeThrough(new CompressionStream("gzip"))).blob() : body,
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
  const repeated = ev.count ? ` ×${ev.count} (首次 ${new Date(ev.firstTs!).toISOString()})` : "";
  const dataStr = ev.data !== undefined ? ` ${JSON.stringify(ev.data)}` : "";
  return `${hh}:${mm}:${ss}.${ms} ${levelMark}/${ev.tag}: ${ev.msg}${repeated}${dataStr}`;
}

export const webDiagLog = new DiagnosticLogStore();
